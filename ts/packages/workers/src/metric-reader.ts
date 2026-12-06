/**
 * The metric reader of a Worker. A periodic reader cannot work in a Worker: a timer runs only while
 * an invocation is alive, and one armed in one invocation never fires once that invocation is
 * gone. This reader has no timer. It collects and exports when the telemetry flushes, skipping
 * unchanged CUMULATIVE snapshots (while always exporting DELTA snapshots and pending exemplars),
 * and optionally throttling collections to at most once per intervalMillis unless the active flush
 * forces metrics (for queue and scheduled handlers on mixed Workers).
 */
import type { ExemplarStore } from "@libo11y/core";
import { hasPendingExemplars } from "@libo11y/core/internal";
import type { Attributes } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode, globalErrorHandler } from "@opentelemetry/core";
import {
  AggregationTemporality,
  DataPointType,
  type ExponentialHistogram,
  type Histogram,
  type MetricData,
  MetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { activeFlushContext } from "./flush.ts";

/** Options for FlushMetricReader. */
export interface FlushMetricReaderOptions {
  readonly exporter: PushMetricExporter;
  /** Optional exemplar store so unchanged cumulative values with new pending exemplars still export. */
  readonly exemplars?: ExemplarStore;
  /** The least time between two exports, in milliseconds. 0 collects on every flush and exports on change. */
  readonly intervalMillis: number;
  /** The collection deadline, in milliseconds. */
  readonly timeoutMillis: number;
  /** The clock. Default Date.now. */
  readonly now?: () => number;
}

function exportOnce(exporter: PushMetricExporter, metrics: ResourceMetrics): Promise<ExportResult> {
  return new Promise((resolve) => {
    try {
      exporter.export(metrics, resolve);
    } catch (err) {
      resolve({ code: ExportResultCode.FAILED, error: err instanceof Error ? err : new Error(String(err)) });
    }
  });
}

function hasAnyDataPoints(rm: ResourceMetrics): boolean {
  for (const sm of rm.scopeMetrics) {
    for (const metric of sm.metrics) {
      if (metric.dataPoints.length > 0) return true;
    }
  }
  return false;
}

function hasDeltaPoints(rm: ResourceMetrics): boolean {
  for (const sm of rm.scopeMetrics) {
    for (const metric of sm.metrics) {
      if (metric.aggregationTemporality === AggregationTemporality.DELTA && metric.dataPoints.length > 0) {
        return true;
      }
    }
  }
  return false;
}

function formatNumber(n: number | undefined): string {
  if (n === undefined) return "u";
  if (Object.is(n, -0)) return "-0";
  return String(n);
}

function canonicalAttributes(attrs: Attributes): string {
  const keys = Object.keys(attrs)
    .filter((k) => attrs[k] !== undefined)
    .sort();
  if (keys.length === 0) return "";
  return JSON.stringify(keys.map((k) => [k, attrs[k]]));
}

function canonicalValue(metric: MetricData, value: unknown): string {
  switch (metric.dataPointType) {
    case DataPointType.SUM:
    case DataPointType.GAUGE:
      return formatNumber(value as number);
    case DataPointType.HISTOGRAM: {
      const h = value as Histogram;
      return JSON.stringify([
        h.count,
        formatNumber(h.sum),
        formatNumber(h.min),
        formatNumber(h.max),
        h.buckets.boundaries,
        h.buckets.counts,
      ]);
    }
    case DataPointType.EXPONENTIAL_HISTOGRAM: {
      const eh = value as ExponentialHistogram;
      return JSON.stringify([
        eh.count,
        formatNumber(eh.sum),
        formatNumber(eh.min),
        formatNumber(eh.max),
        eh.scale,
        eh.zeroCount,
        eh.positive.offset,
        eh.positive.bucketCounts,
        eh.negative.offset,
        eh.negative.bucketCounts,
      ]);
    }
    default:
      return JSON.stringify(value);
  }
}

/**
 * Deterministic canonical fingerprint of all CUMULATIVE data points in rm, independent of
 * collection timestamps and insertion order.
 */
function fingerprintCumulative(rm: ResourceMetrics): string {
  const entries: string[] = [];
  for (const sm of rm.scopeMetrics) {
    const scope = `${sm.scope.name}\u0000${sm.scope.version ?? ""}\u0000${sm.scope.schemaUrl ?? ""}`;
    for (const metric of sm.metrics) {
      if (metric.aggregationTemporality !== AggregationTemporality.CUMULATIVE) continue;
      if (metric.dataPoints.length === 0) continue;
      const monotonic = metric.dataPointType === DataPointType.SUM ? (metric.isMonotonic ? "1" : "0") : "";
      const metricType = String((metric.descriptor as { readonly type?: unknown }).type ?? "");
      const descriptor = `${metric.descriptor.name}\u0000${metricType}\u0000${metric.descriptor.unit}\u0000${metric.dataPointType}\u0000${monotonic}`;
      const points = metric.dataPoints
        .map((dp) => `${canonicalAttributes(dp.attributes)}=${canonicalValue(metric, dp.value)}`)
        .sort();
      entries.push(`${scope}\u0001${descriptor}\u0002${points.join("\u0003")}`);
    }
  }
  entries.sort();
  return entries.join("\u0004");
}

/** A dirty-aware metric reader that exports on flush, optionally throttled, and on shutdown. */
export class FlushMetricReader extends MetricReader {
  private readonly exporter: PushMetricExporter;
  private readonly exemplars: ExemplarStore | undefined;
  private readonly intervalMillis: number;
  private readonly timeoutMillis: number;
  private readonly now: () => number;
  private last: number | undefined;
  private collectingSince: number | undefined;
  private collectingToken = 0;
  private lastExportedKey: string | undefined;
  private latestDispatchedKey: string | undefined;
  private lastSuccessSeq = 0;
  private nextSeq = 0;
  private inFlightCount = 0;

  constructor(opts: FlushMetricReaderOptions) {
    const exporter = opts.exporter;
    super({
      ...(exporter.selectAggregation === undefined
        ? {}
        : { aggregationSelector: exporter.selectAggregation.bind(exporter) }),
      ...(exporter.selectAggregationTemporality === undefined
        ? {}
        : { aggregationTemporalitySelector: exporter.selectAggregationTemporality.bind(exporter) }),
    });
    this.exporter = exporter;
    this.exemplars = opts.exemplars;
    this.intervalMillis = Math.max(0, Number.isFinite(opts.intervalMillis) ? opts.intervalMillis : 0);
    this.timeoutMillis = opts.timeoutMillis;
    this.now = opts.now ?? Date.now;
  }

  /** Whether a flush now would collect: the interval has passed since the last export began. */
  due(): boolean {
    if (this.last === undefined) return true;
    const elapsed = this.now() - this.last;
    // A clock that went backwards is due, so a skewed clock cannot stop exports.
    return elapsed < 0 || elapsed >= this.intervalMillis;
  }

  private isCollecting(): boolean {
    if (this.collectingSince === undefined) return false;
    const elapsed = this.now() - this.collectingSince;
    const windowMillis = this.timeoutMillis > 0 ? this.timeoutMillis : this.intervalMillis;
    // Match due(): a backwards clock or elapsed >= windowMillis releases a stale guard
    // left behind if workerd cancelled an earlier invocation before finally ran.
    if (elapsed < 0 || elapsed >= windowMillis) {
      this.collectingSince = undefined;
      return false;
    }
    return true;
  }

  protected override async onForceFlush(): Promise<void> {
    const forced = activeFlushContext()?.forceMetrics === true;
    const reserve = !forced && this.intervalMillis > 0;
    if (reserve && (this.isCollecting() || !this.due())) return;
    const dispatched = await this.run(reserve);
    if (dispatched) await this.exporter.forceFlush();
  }

  protected override async onShutdown(): Promise<void> {
    await this.run(false);
    await this.exporter.shutdown();
  }

  // run collects once and exports when dirty. Two flushes never share one export promise: in
  // workerd a promise belongs to the invocation that made it, so a flush that waited for another
  // invocation's export could be left waiting when that invocation ends. Instead, inFlightCount
  // and latestDispatchedKey are updated synchronously before awaiting export so concurrent
  // read-only flushes never stampede, while intervening transitions such as 1 -> 2 -> 1 while 2 is
  // in flight always dispatch.
  private async run(reserveCollection: boolean): Promise<boolean> {
    let dispatched = false;
    let myToken = 0;
    if (reserveCollection) {
      myToken = ++this.collectingToken;
      this.collectingSince = this.now();
    }
    try {
      let resourceMetrics: ResourceMetrics;
      let key: string;
      let trackCumulative: boolean;
      let seq: number;
      try {
        const collected = await this.collect({ timeoutMillis: this.timeoutMillis });
        resourceMetrics = collected.resourceMetrics;
        if (!hasAnyDataPoints(resourceMetrics)) return false;

        const hasDelta = hasDeltaPoints(resourceMetrics);
        key = fingerprintCumulative(resourceMetrics);
        const hasExemplars =
          this.exemplars !== undefined && hasPendingExemplars(this.exemplars, resourceMetrics);

        if (!hasDelta && !hasExemplars) {
          if (
            (this.inFlightCount === 0 && key === this.lastExportedKey) ||
            (this.inFlightCount > 0 && key === this.latestDispatchedKey)
          ) {
            return false;
          }
        }

        trackCumulative = key !== "";
        seq = ++this.nextSeq;
        if (trackCumulative) {
          this.inFlightCount += 1;
          this.latestDispatchedKey = key;
        }
        this.last = this.now();
        dispatched = true;
      } finally {
        if (reserveCollection && this.collectingToken === myToken) {
          this.collectingSince = undefined;
        }
      }

      let result: ExportResult;
      try {
        result = await exportOnce(this.exporter, resourceMetrics);
      } finally {
        if (trackCumulative) this.inFlightCount -= 1;
      }

      if (result.code === ExportResultCode.SUCCESS) {
        if (trackCumulative && seq > this.lastSuccessSeq) {
          this.lastSuccessSeq = seq;
          this.lastExportedKey = key;
        }
        return true;
      }
      throw result.error ?? new Error("o11y: metric export failed");
    } catch (err) {
      globalErrorHandler(err as Error);
      return dispatched;
    }
  }
}
