/**
 * OTLP/HTTP export over fetch, for each signal core routes to otlp or console.
 *
 * Configuration resolution, bounded retry (up to 2 retries / 3 total attempts with 200-1000 ms
 * equal jitter capped within the shared export and waitUntil flush deadline), gzip compression,
 * and bounded 2xx partialSuccess inspection all live in @libo11y/core/internal. This module keeps
 * only the thin fetch / Workers VPC binding sender racing against an AbortController timer.
 */
import {
  type ExporterRequest,
  type ExporterSet,
  exemplarMetricExporter,
  O11yError,
  OtlpJsonMetricsSerializer,
} from "@libo11y/core";
import { OtlpProtobufMetricsSerializer } from "@libo11y/core/edge";
import {
  clampTimerMillis,
  classifyHttpStatus,
  gzipBytes,
  type HttpStatusPolicy,
  inspectPartialSuccess,
  joinOtlpSignalPath,
  type OtlpAttemptResult,
  type OtlpEnvProfile,
  type OtlpRetryPolicy,
  type OtlpSignal,
  type OtlpTemporalityPreference,
  type RetryTimers,
  readBoundedResponseBytes,
  resolveOtlpSignalConfig,
  retryOtlpSend,
} from "@libo11y/core/internal";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import {
  type ISerializer,
  JsonLogsSerializer,
  JsonTraceSerializer,
  ProtobufLogsSerializer,
  ProtobufTraceSerializer,
} from "@opentelemetry/otlp-transformer";
import {
  ConsoleLogRecordExporter,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {
  AggregationTemporality,
  ConsoleMetricExporter,
  InstrumentType,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { ConsoleSpanExporter, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import type { OtelEnv } from "./env.ts";
import { activeFlushContext } from "./flush.ts";
import { FlushMetricReader } from "./metric-reader.ts";

/** A fetch function: the global fetch, or a binding's, such as `(req) => env.OTLP.fetch(req)`. */
export type WorkersFetch = (request: Request) => Promise<Response>;

/** Where and how the exporters send. Each field beats its OTEL_EXPORTER_OTLP_* variable. */
export interface WorkersExporterOptions {
  /**
   * The base URL, as OTEL_EXPORTER_OTLP_ENDPOINT: each signal posts to it with v1/traces, v1/metrics
   * or v1/logs appended. Default http://localhost:4318.
   */
  readonly endpoint?: string;
  /** The full URL for spans, as OTEL_EXPORTER_OTLP_TRACES_ENDPOINT. Beats endpoint. */
  readonly tracesEndpoint?: string;
  /** The full URL for metrics, as OTEL_EXPORTER_OTLP_METRICS_ENDPOINT. Beats endpoint. */
  readonly metricsEndpoint?: string;
  /** The full URL for log records, as OTEL_EXPORTER_OTLP_LOGS_ENDPOINT. Beats endpoint. */
  readonly logsEndpoint?: string;
  /** Headers sent with every export, on top of those OTEL_EXPORTER_OTLP_HEADERS names. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * The function every export goes through. Default the global fetch. Pass a binding's to export
   * through a service binding or a Workers VPC binding: `(req) => env.OTLP.fetch(req)`.
   */
  readonly fetch?: WorkersFetch;
  /** gzip the bodies with CompressionStream. Default OTEL_EXPORTER_OTLP_COMPRESSION, else "none". */
  readonly compression?: "gzip" | "none";
  /** The deadline of one export in milliseconds. Default OTEL_EXPORTER_OTLP_TIMEOUT, else 10000. */
  readonly timeoutMillis?: number;
}

/** The options buildExporters takes beside core's request. */
export interface WorkersExportConfig {
  readonly env: OtelEnv;
  readonly exporter?: WorkersExporterOptions | undefined;
  /** The least time between two metric exports of one isolate, in milliseconds. */
  readonly metricsFlushIntervalMillis: number;
}

/** One signal's resolved export settings. */
export interface SignalExport {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly compression: "gzip" | "none";
  readonly timeoutMillis: number;
  readonly temporalityPreference?: OtlpTemporalityPreference;
  readonly fetch: WorkersFetch;
}

const DEFAULT_ENDPOINT = "http://localhost:4318";
const PROTOBUF = "application/x-protobuf";
const JSON_TYPE = "application/json";

const WORKERS_ENV_PROFILE: OtlpEnvProfile = {
  envKeys: "full",
  urlMode: "standard",
  timeoutParseMode: "strict-uint",
  defaultEndpoint: DEFAULT_ENDPOINT,
  defaultCompression: "none",
  defaultProtocol: "http/protobuf",
};

const WORKERS_STATUS_POLICY: HttpStatusPolicy = {
  retryableStatuses: [429, 502, 503, 504],
  retryAfterStatuses: "all-retryable",
  retryAfterMode: "strict-rfc9110",
};

const WORKERS_RETRY_BASE: Omit<OtlpRetryPolicy, "timeoutMillis" | "timers" | "abortedError"> = {
  maxRetries: 2,
  timeoutMode: "shared-deadline",
  initialBackoffMillis: 200,
  maxBackoffMillis: 1000,
  backoffMultiplier: 2,
  jitterMode: "equal-jitter",
  jitterRatio: 0.2,
  retryAfterMode: "override",
};

const DEFAULT_RETRY_TIMERS: RetryTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
};

function globalFetch(request: Request): Promise<Response> {
  return fetch(request);
}

/** Appends a signal path to a base URL as the OTLP exporter specification says. */
export function signalUrl(base: string, signal: OtlpSignal): string {
  return joinOtlpSignalPath(base, signal);
}

/** Resolves one signal's export settings: option, then signal variable, then shared variable, then default. */
export function resolveSignalExport(
  signal: OtlpSignal,
  options: WorkersExporterOptions | undefined,
  env: OtelEnv,
): SignalExport {
  const resolved = resolveOtlpSignalConfig(signal, options ?? {}, env, WORKERS_ENV_PROFILE);
  return {
    url: resolved.url ?? joinOtlpSignalPath(DEFAULT_ENDPOINT, signal),
    headers: resolved.headers,
    compression: resolved.compression,
    timeoutMillis: resolved.timeoutMillis,
    temporalityPreference: resolved.temporalityPreference,
    fetch: options?.fetch ?? globalFetch,
  };
}

/** An export that got an HTTP status outside 2xx. */
export class OtlpHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`OTLP export failed with HTTP status ${status}`);
    this.name = "OtlpHttpError";
    this.status = status;
  }
}

/** An export that did not finish before its deadline, or was stopped by shutdown. */
export class OtlpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function compressWithin(
  body: Uint8Array,
  budgetMillis: number,
  shutdownSignal: AbortSignal,
  timers: RetryTimers,
): Promise<Uint8Array | undefined> {
  if (shutdownSignal.aborted) {
    return Promise.reject(
      toError(
        shutdownSignal.reason ??
          new OtlpTimeoutError("o11y: the exporter shut down before the export finished"),
      ),
    );
  }
  let timer: unknown;
  let onAbort: (() => void) | undefined;
  const bounded = new Promise<never>((_, reject) => {
    onAbort = () =>
      reject(
        toError(
          shutdownSignal.reason ??
            new OtlpTimeoutError("o11y: the exporter shut down before the export finished"),
        ),
      );
    shutdownSignal.addEventListener("abort", onAbort, { once: true });
    timer = timers.setTimeout(() => {
      reject(new OtlpTimeoutError("o11y: the export did not finish before its deadline"));
    }, clampTimerMillis(budgetMillis));
  });
  return Promise.race([gzipBytes(body), bounded]).finally(() => {
    if (timer !== undefined) timers.clearTimeout(timer);
    if (onAbort !== undefined) shutdownSignal.removeEventListener("abort", onAbort);
  });
}

function failed(error: unknown): ExportResult {
  return { code: ExportResultCode.FAILED, error: toError(error) };
}

/**
 * Posts one signal's serialized batches over fetch with bounded retry inside the shared export
 * and flush deadline. shutdown() stops what is in flight and fails every later export. Nothing
 * here throws to the caller.
 */
export class FetchOtlpExporter<Internal> {
  private readonly signal: OtlpSignal;
  private readonly settings: SignalExport;
  private readonly contentType: string;
  private readonly serializer: ISerializer<Internal, unknown>;
  private readonly timers: RetryTimers;
  private readonly inFlight = new Set<AbortController>();
  private stopped = false;

  constructor(
    settings: SignalExport,
    contentType: string,
    serializer: ISerializer<Internal, unknown>,
    signal: OtlpSignal = "traces",
    timers?: RetryTimers,
  ) {
    this.signal = signal;
    this.settings = settings;
    this.contentType = contentType;
    this.serializer = serializer;
    this.timers = timers ?? DEFAULT_RETRY_TIMERS;
  }

  export(items: Internal, resultCallback: (result: ExportResult) => void): void {
    if (this.stopped) {
      resultCallback(failed(new Error("o11y: the exporter is shut down")));
      return;
    }
    let body: Uint8Array | undefined;
    try {
      body = this.serializer.serializeRequest(items);
    } catch (err) {
      resultCallback(failed(err));
      return;
    }
    if (body === undefined) {
      resultCallback(failed(new Error("o11y: the batch could not be serialized")));
      return;
    }
    this.send(body).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (err: unknown) => resultCallback(failed(err)),
    );
  }

  private async send(body: Uint8Array): Promise<void> {
    const { url, headers, compression, timeoutMillis, fetch: send } = this.settings;
    const timers = this.timers;
    const startedAt = timers.now();
    const flushCtx = activeFlushContext();
    const remainingFlush =
      flushCtx !== undefined ? Math.max(0, flushCtx.deadlineAt - startedAt) : Number.POSITIVE_INFINITY;
    const initialBudget = Math.min(timeoutMillis, remainingFlush);
    if (initialBudget <= 0) {
      throw new OtlpTimeoutError("o11y: the export did not finish before its deadline");
    }
    const deadlineAt = startedAt + initialBudget;

    const controller = new AbortController();
    this.inFlight.add(controller);
    try {
      let payload: Uint8Array = body;
      let compressed = false;
      if (compression === "gzip") {
        const gz = await compressWithin(body, initialBudget, controller.signal, timers);
        if (gz !== undefined) {
          payload = gz;
          compressed = true;
        }
      }
      if (controller.signal.aborted) {
        throw toError(
          controller.signal.reason ??
            new OtlpTimeoutError("o11y: the exporter shut down before the export finished"),
        );
      }
      const budgetMillis = deadlineAt - timers.now();
      if (budgetMillis <= 0) {
        throw new OtlpTimeoutError("o11y: the export did not finish before its deadline");
      }
      const baseHeaders = new Headers(headers);
      baseHeaders.set("content-type", this.contentType);
      if (compressed) baseHeaders.set("content-encoding", "gzip");
      else baseHeaders.delete("content-encoding");

      const result = await retryOtlpSend(
        (remainingMillis) =>
          this.attemptSend(send, url, baseHeaders, payload, remainingMillis, controller.signal, timers),
        {
          ...WORKERS_RETRY_BASE,
          timeoutMillis: budgetMillis,
          timers,
          abortedError: () =>
            toError(
              controller.signal.reason ??
                new OtlpTimeoutError("o11y: the exporter shut down before the export finished"),
            ),
        },
        controller.signal,
      );
      if (result.status !== "success") {
        throw result.error ?? new Error("o11y: OTLP export failed");
      }
    } finally {
      this.inFlight.delete(controller);
    }
  }

  private async attemptSend(
    send: WorkersFetch,
    url: string,
    baseHeaders: Headers,
    payload: Uint8Array,
    remainingMillis: number,
    shutdownSignal: AbortSignal,
    timers: RetryTimers,
  ): Promise<OtlpAttemptResult<void>> {
    if (shutdownSignal.aborted) {
      return {
        status: "failure",
        error: toError(
          shutdownSignal.reason ??
            new OtlpTimeoutError("o11y: the exporter shut down before the export finished"),
        ),
      };
    }
    if (remainingMillis <= 0) {
      return {
        status: "failure",
        error: new OtlpTimeoutError("o11y: the export did not finish before its deadline"),
      };
    }

    const attemptController = new AbortController();
    const onShutdown = (): void => {
      attemptController.abort(
        shutdownSignal.reason ??
          new OtlpTimeoutError("o11y: the exporter shut down before the export finished"),
      );
    };
    shutdownSignal.addEventListener("abort", onShutdown, { once: true });

    let timedOut = false;
    const timer = timers.setTimeout(() => {
      timedOut = true;
      attemptController.abort(new OtlpTimeoutError("o11y: the export did not finish before its deadline"));
    }, clampTimerMillis(remainingMillis));

    try {
      const request = new Request(url, {
        method: "POST",
        headers: new Headers(baseHeaders),
        body: payload as Uint8Array<ArrayBuffer>,
        signal: attemptController.signal,
      });
      const aborted = new Promise<never>((_, reject) => {
        if (attemptController.signal.aborted) {
          reject(attemptController.signal.reason);
          return;
        }
        attemptController.signal.addEventListener("abort", () => reject(attemptController.signal.reason), {
          once: true,
        });
      });

      let response: Response;
      try {
        // A binding's fetch may not honor the signal, so the deadline also races it.
        response = await Promise.race([Promise.resolve().then(() => send(request)), aborted]);
      } catch (err) {
        if (shutdownSignal.aborted) {
          return { status: "failure", error: toError(shutdownSignal.reason ?? err) };
        }
        if (timedOut || attemptController.signal.aborted) {
          return {
            status: "failure",
            error:
              attemptController.signal.reason instanceof Error
                ? attemptController.signal.reason
                : new OtlpTimeoutError("o11y: the export did not finish before its deadline"),
          };
        }
        return { status: "retryable", error: toError(err) };
      }

      const classification = classifyHttpStatus(
        response.status,
        response.headers.get("retry-after"),
        WORKERS_STATUS_POLICY,
        timers.now(),
      );
      if (classification.kind === "ok") {
        const bytes = await Promise.race([
          readBoundedResponseBytes(response),
          aborted.catch(() => undefined),
        ]);
        inspectPartialSuccess(this.signal, response.status, bytes, this.serializer);
        return { status: "success" };
      }

      // Release the unread error body asynchronously so a slow or hanging cancel() never stalls
      // retry classification or consumes the remaining retry budget.
      try {
        void response.body?.cancel().catch(() => {});
      } catch {
        // The body is not needed; a failure to release it changes nothing.
      }
      const httpError = new OtlpHttpError(response.status);
      if (classification.kind === "retry") {
        return { status: "retryable", retryInMillis: classification.retryAfterMillis, error: httpError };
      }
      return { status: "failure", error: httpError };
    } finally {
      timers.clearTimeout(timer);
      shutdownSignal.removeEventListener("abort", onShutdown);
    }
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    this.stopped = true;
    for (const controller of this.inFlight) {
      controller.abort(new OtlpTimeoutError("o11y: the exporter shut down before the export finished"));
    }
    return Promise.resolve();
  }
}

/**
 * The OTLP metric exporter: CUMULATIVE temporality, which Prometheus' OTLP receiver requires,
 * unless OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE says delta or lowmemory.
 */
class FetchOtlpMetricExporter extends FetchOtlpExporter<ResourceMetrics> implements PushMetricExporter {
  private readonly preference: OtlpTemporalityPreference;

  constructor(
    settings: SignalExport,
    contentType: string,
    serializer: ISerializer<ResourceMetrics, unknown>,
    preference: OtlpTemporalityPreference,
  ) {
    super(settings, contentType, serializer, "metrics");
    this.preference = preference;
  }

  selectAggregationTemporality(instrumentType: InstrumentType): AggregationTemporality {
    if (this.preference === "cumulative") return AggregationTemporality.CUMULATIVE;
    switch (instrumentType) {
      case InstrumentType.COUNTER:
      case InstrumentType.OBSERVABLE_COUNTER:
      case InstrumentType.HISTOGRAM:
        return AggregationTemporality.DELTA;
      case InstrumentType.OBSERVABLE_GAUGE:
      case InstrumentType.GAUGE:
        return this.preference === "delta" ? AggregationTemporality.DELTA : AggregationTemporality.CUMULATIVE;
      default:
        return AggregationTemporality.CUMULATIVE;
    }
  }
}

type ExporterKind = "span exporter" | "metric reader" | "log exporter";

// build runs a constructor and reports a failure as Go's "o11y: building <kind>: %w".
function build<T>(kind: ExporterKind, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw new O11yError(
      "EXPORTER",
      `o11y: building ${kind}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function spanExporter(req: ExporterRequest, config: WorkersExportConfig): SpanExporter | undefined {
  const { traces, protocol } = req.config;
  if (traces === "console") return new ConsoleSpanExporter();
  if (traces !== "otlp") return undefined;
  return build("span exporter", () => {
    const json = protocol.traces === "http/json";
    return new FetchOtlpExporter<ReadableSpan[]>(
      resolveSignalExport("traces", config.exporter, config.env),
      json ? JSON_TYPE : PROTOBUF,
      json ? JsonTraceSerializer : ProtobufTraceSerializer,
      "traces",
    );
  });
}

function logExporter(req: ExporterRequest, config: WorkersExportConfig): LogRecordExporter | undefined {
  const { logs, protocol } = req.config;
  if (logs === "console") return new ConsoleLogRecordExporter();
  if (logs !== "otlp") return undefined;
  return build("log exporter", () => {
    const json = protocol.logs === "http/json";
    return new FetchOtlpExporter<ReadableLogRecord[]>(
      resolveSignalExport("logs", config.exporter, config.env),
      json ? JSON_TYPE : PROTOBUF,
      json ? JsonLogsSerializer : ProtobufLogsSerializer,
      "logs",
    );
  });
}

function metricReader(req: ExporterRequest, config: WorkersExportConfig): FlushMetricReader | undefined {
  const { metrics, protocol, metricExport } = req.config;
  if (metrics !== "otlp" && metrics !== "console") return undefined;
  return build("metric reader", () => {
    const json = protocol.metrics === "http/json";
    const resolved =
      metrics === "otlp" ? resolveSignalExport("metrics", config.exporter, config.env) : undefined;
    const inner: PushMetricExporter =
      metrics === "console"
        ? new ConsoleMetricExporter({ temporalitySelector: () => AggregationTemporality.CUMULATIVE })
        : new FetchOtlpMetricExporter(
            resolved as SignalExport,
            json ? JSON_TYPE : PROTOBUF,
            json ? OtlpJsonMetricsSerializer : OtlpProtobufMetricsSerializer,
            resolved?.temporalityPreference ?? "cumulative",
          );
    return new FlushMetricReader({
      exporter: exemplarMetricExporter(inner, req.exemplars),
      exemplars: req.exemplars,
      intervalMillis: config.metricsFlushIntervalMillis,
      timeoutMillis: metricExport.timeoutMillis,
    });
  });
}

/** Builds the exporters for every signal the configuration routes to "otlp" or "console". */
export function buildExporters(req: ExporterRequest, config: WorkersExportConfig): ExporterSet {
  const spans = spanExporter(req, config);
  const reader = metricReader(req, config);
  const logs = logExporter(req, config);
  return {
    ...(spans === undefined ? {} : { spanExporter: spans }),
    ...(reader === undefined ? {} : { metricReader: reader }),
    ...(logs === undefined ? {} : { logExporter: logs }),
  };
}
