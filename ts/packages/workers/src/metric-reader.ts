/**
 * The metric reader of a Worker. A periodic reader cannot work in a Worker: a timer runs only while
 * an invocation is alive, and one armed in one invocation never fires once that invocation is
 * gone. This reader has no timer. It collects and exports when the telemetry flushes, which the
 * Workers helpers do after every invocation, and at most once per intervalMillis, so a busy isolate
 * does not ship metrics with every request. Shutdown always exports.
 *
 * With CUMULATIVE temporality, which the exporters ask for, a skipped flush loses nothing: the next
 * export carries every measurement since the isolate started.
 */
import { type ExportResult, ExportResultCode, globalErrorHandler } from "@opentelemetry/core";
import { MetricReader, type PushMetricExporter, type ResourceMetrics } from "@opentelemetry/sdk-metrics";

/** Options for FlushMetricReader. */
export interface FlushMetricReaderOptions {
  readonly exporter: PushMetricExporter;
  /** The least time between two exports, in milliseconds. 0 exports on every flush. */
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

/** A metric reader that exports on flush, throttled, and on shutdown. */
export class FlushMetricReader extends MetricReader {
  private readonly exporter: PushMetricExporter;
  private readonly intervalMillis: number;
  private readonly timeoutMillis: number;
  private readonly now: () => number;
  private last: number | undefined;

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
    this.intervalMillis = Math.max(0, Number.isFinite(opts.intervalMillis) ? opts.intervalMillis : 0);
    this.timeoutMillis = opts.timeoutMillis;
    this.now = opts.now ?? Date.now;
  }

  /** Whether a flush now would export: the interval has passed since the last export began. */
  due(): boolean {
    if (this.last === undefined) return true;
    const elapsed = this.now() - this.last;
    // A clock that went backwards is due, so a skewed clock cannot stop exports.
    return elapsed < 0 || elapsed >= this.intervalMillis;
  }

  protected override async onForceFlush(): Promise<void> {
    if (!this.due()) return;
    await this.run();
    await this.exporter.forceFlush();
  }

  protected override async onShutdown(): Promise<void> {
    await this.run();
    await this.exporter.shutdown();
  }

  // run collects and exports once. A failure goes to the error handler, as upstream's periodic
  // reader reports it; core's export watch has already seen it. Two flushes never share one run:
  // in workerd a promise belongs to the invocation that made it, so a flush that waited for
  // another invocation's export could be left waiting when that invocation ends. The time of the
  // last export is set before anything is awaited, so overlapping flushes still export once.
  private async run(): Promise<void> {
    this.last = this.now();
    try {
      const { resourceMetrics } = await this.collect({ timeoutMillis: this.timeoutMillis });
      if (resourceMetrics.scopeMetrics.length === 0) return;
      const result = await exportOnce(this.exporter, resourceMetrics);
      if (result.code !== ExportResultCode.SUCCESS) {
        throw result.error ?? new Error("o11y: metric export failed");
      }
    } catch (err) {
      globalErrorHandler(err as Error);
    }
  }
}
