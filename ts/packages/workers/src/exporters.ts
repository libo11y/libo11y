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
  selfMeterProviderFor,
  stripResourceAttributes,
} from "@libo11y/core/internal";
import { type Counter, ROOT_CONTEXT, ValueType } from "@opentelemetry/api";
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
import { VERSION } from "./version.ts";

/** Self-metric counter incremented when an OTLP export fails finally after retries are exhausted. */
export const METRIC_EXPORT_FAILURES = "o11y.export.failures";

/** Metrics aggregation temporality preference for a Workers OTLP exporter. */
export type MetricsTemporalityPreference = "cumulative" | "delta" | "lowmemory";

/** A fetch function: the global fetch, or a binding's, such as `(req) => env.OTLP.fetch(req)`. */
export type WorkersFetch = (request: Request) => Promise<Response>;

/** Where and how an exporter sends. On the primary exporter, each field beats its OTEL_EXPORTER_OTLP_* variable. */
export interface WorkersExporterOptions {
  /**
   * Optional bounded name identifying this exporter in diagnostics and the `o11y.exporter`
   * attribute of `o11y.export.failures` (defaults to `"primary"` or `"additional-<index>"`).
   */
  readonly name?: string;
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
  /**
   * OTLP wire protocol for this exporter (`"http/protobuf"` or `"http/json"`). Defaults to the
   * signal's resolved protocol.
   */
  readonly protocol?: "http/protobuf" | "http/json";
  /**
   * Metrics aggregation temporality preference (`"cumulative"`, `"delta"`, or `"lowmemory"`).
   * Beats OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE. Setting
   * `temporalityPreference: "delta"` explicitly defaults `stripIsolateIdentity` to `true`
   * (omitting `service.instance.id`, `faas.instance`, and `*.isolate.id` from metric resources and
   * exporting all instruments, including UpDownCounters, with DELTA temporality). Setting only
   * `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta` keeps OTel spec-compliant behavior
   * (CUMULATIVE UpDownCounters and `service.instance.id` preserved) unless
   * `stripIsolateIdentity: true` is also set. Default `"cumulative"`.
   */
  readonly temporalityPreference?: MetricsTemporalityPreference;
  /**
   * Omit per-isolate identity (`service.instance.id`, `faas.instance`, `isolate.id`, `*.isolate.id`)
   * from metric resources and export every instrument (including UpDownCounters) with DELTA
   * temporality so series from different isolates cannot collide. Defaults to `true` when
   * `temporalityPreference: "delta"` is set explicitly in code, and `false` otherwise (keeping
   * env-only `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta` spec-compliant). Only valid
   * with delta temporality.
   */
  readonly stripIsolateIdentity?: boolean;
}

/** The options buildExporters takes beside core's request. */
export interface WorkersExportConfig {
  readonly env: OtelEnv;
  readonly exporter?: WorkersExporterOptions | undefined;
  /** Additional exporters receiving every signal independently, each with its own endpoint/fetch/temporality. */
  readonly additionalExporters?: readonly WorkersExporterOptions[] | undefined;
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
const WORKERS_SCOPE = "@libo11y/workers";
const VALID_TEMPORALITIES: readonly string[] = ["cumulative", "delta", "lowmemory"];
const VALID_PROTOCOLS: readonly string[] = ["http/protobuf", "http/json"];
const ISOLATE_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  "service.instance.id",
  "faas.instance",
  "isolate.id",
]);

function isIsolateIdentityKey(key: string): boolean {
  return ISOLATE_IDENTITY_KEYS.has(key) || key.endsWith(".isolate.id");
}

const strippedMetricResources = new WeakMap<ResourceMetrics["resource"], ResourceMetrics["resource"]>();

function stripIsolateIdentity(metrics: ResourceMetrics): ResourceMetrics {
  const original = metrics.resource;
  let stripped = strippedMetricResources.get(original);
  if (stripped === undefined) {
    stripped = stripResourceAttributes(original, isIsolateIdentityKey);
    strippedMetricResources.set(original, stripped);
  }
  return stripped === original ? metrics : { ...metrics, resource: stripped };
}

function validateExporterOptions(options: WorkersExporterOptions | undefined, label: string): void {
  if (options === undefined) return;
  const pref: unknown = options.temporalityPreference;
  if (pref !== undefined && pref !== null && !VALID_TEMPORALITIES.includes(pref as string)) {
    throw new O11yError(
      "INVALID_OPTION",
      `o11y: invalid ${label}.temporalityPreference ${JSON.stringify(pref)}; must be one of ${VALID_TEMPORALITIES.join(", ")}`,
    );
  }
  const proto: unknown = options.protocol;
  if (proto !== undefined && proto !== null && !VALID_PROTOCOLS.includes(proto as string)) {
    throw new O11yError(
      "UNSUPPORTED_PROTOCOL",
      `o11y: unsupported OTLP protocol ${JSON.stringify(proto)} on ${label}; must be http/protobuf or http/json`,
    );
  }
  const strip: unknown = options.stripIsolateIdentity;
  if (strip !== undefined && typeof strip !== "boolean") {
    throw new O11yError(
      "INVALID_OPTION",
      `o11y: invalid ${label}.stripIsolateIdentity ${JSON.stringify(strip)}; must be a boolean`,
    );
  }
}

function exportFailureErrorType(err: unknown): string {
  if (err instanceof OtlpHttpError) return String(err.status);
  if (err instanceof Error && err.name !== "") return err.name;
  return "_OTHER";
}

function createFailureRecorder(
  req: ExporterRequest,
): (signal: OtlpSignal, exporterName: string, err: unknown) => void {
  let counter: Counter | undefined;
  return (signal, exporterName, err) => {
    try {
      if (counter === undefined) {
        const provider = selfMeterProviderFor(req.exemplars);
        if (provider === undefined) return;
        counter = provider.getMeter(WORKERS_SCOPE, VERSION).createCounter(METRIC_EXPORT_FAILURES, {
          unit: "{failure}",
          description: "Final telemetry export failures after retries are exhausted.",
          valueType: ValueType.INT,
        });
      }
      counter.add(
        1,
        {
          "o11y.signal": signal,
          "o11y.exporter": exporterName,
          "error.type": exportFailureErrorType(err),
        },
        ROOT_CONTEXT,
      );
    } catch {
      // Self-metric recording must never throw into export callbacks.
    }
  };
}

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
  private readonly onFinalFailure: ((err: unknown) => void) | undefined;
  private readonly isAdditional: boolean;
  private readonly inFlight = new Set<AbortController>();
  private stopped = false;

  constructor(
    settings: SignalExport,
    contentType: string,
    serializer: ISerializer<Internal, unknown>,
    signal: OtlpSignal = "traces",
    timers?: RetryTimers,
    onFinalFailure?: (err: unknown) => void,
    isAdditional = false,
  ) {
    this.signal = signal;
    this.settings = settings;
    this.contentType = contentType;
    this.serializer = serializer;
    this.timers = timers ?? DEFAULT_RETRY_TIMERS;
    this.onFinalFailure = onFinalFailure;
    this.isAdditional = isAdditional;
  }

  private recordFailure(err: unknown): void {
    if (this.stopped) return;
    try {
      this.onFinalFailure?.(err);
    } catch {
      // Failure reporting never throws.
    }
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
      this.recordFailure(err);
      resultCallback(failed(err));
      return;
    }
    if (body === undefined) {
      const err = new Error("o11y: the batch could not be serialized");
      this.recordFailure(err);
      resultCallback(failed(err));
      return;
    }
    this.send(body).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (err: unknown) => {
        this.recordFailure(err);
        resultCallback(failed(err));
      },
    );
  }

  private async send(body: Uint8Array): Promise<void> {
    const { url, headers, compression, timeoutMillis, fetch: send } = this.settings;
    const timers = this.timers;
    const startedAt = timers.now();
    const flushCtx = activeFlushContext();
    const remainingFlush =
      flushCtx !== undefined ? Math.max(0, flushCtx.deadlineAt - startedAt) : Number.POSITIVE_INFINITY;
    // Additional exporters get their own bounded share slightly inside the flush deadline so a
    // hanging additional exporter aborts and records its failure metric cleanly before the outer
    // flush deadline fires, without ever consuming the primary exporter's concurrent share.
    const flushShare =
      this.isAdditional && Number.isFinite(remainingFlush) && remainingFlush > 0
        ? remainingFlush > 80
          ? remainingFlush - 40
          : Math.max(1, Math.floor(remainingFlush * 0.8))
        : remainingFlush;
    const initialBudget = Math.min(timeoutMillis, flushShare);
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
 * unless temporalityPreference or OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE says delta
 * or lowmemory. In delta mode, metric resources omit per-isolate identity (service.instance.id,
 * faas.instance, *.isolate.id) while spans and logs keep it.
 */
class FetchOtlpMetricExporter extends FetchOtlpExporter<ResourceMetrics> implements PushMetricExporter {
  private readonly preference: OtlpTemporalityPreference;
  private readonly stripIdentity: boolean;

  constructor(
    settings: SignalExport,
    contentType: string,
    serializer: ISerializer<ResourceMetrics, unknown>,
    preference: OtlpTemporalityPreference,
    stripIdentity: boolean,
    onFinalFailure?: (err: unknown) => void,
    isAdditional = false,
  ) {
    super(settings, contentType, serializer, "metrics", undefined, onFinalFailure, isAdditional);
    this.preference = preference;
    this.stripIdentity = stripIdentity;
  }

  override export(items: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    super.export(this.stripIdentity ? stripIsolateIdentity(items) : items, resultCallback);
  }

  selectAggregationTemporality(instrumentType: InstrumentType): AggregationTemporality {
    if (this.preference === "cumulative") return AggregationTemporality.CUMULATIVE;
    // When isolate identity is stripped in delta mode, every instrument (including UpDownCounter /
    // ObservableUpDownCounter) exports DELTA temporality so series from different isolates can
    // never collide without service.instance.id.
    if (this.preference === "delta" && this.stripIdentity) return AggregationTemporality.DELTA;
    // OTel spec table for OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta / lowmemory:
    // UpDownCounters stay CUMULATIVE (and service.instance.id is preserved on metric resources).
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

function exporterNameOf(options: WorkersExporterOptions | undefined, fallback: string): string {
  const trimmed = options?.name?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : fallback;
}

function resolveExporterSettings(
  signal: OtlpSignal,
  options: WorkersExporterOptions | undefined,
  env: OtelEnv,
  inheritEnv: boolean,
): SignalExport {
  return resolveSignalExport(
    signal,
    inheritEnv ? options : ({ ...options, hermetic: true } as WorkersExporterOptions),
    inheritEnv ? env : {},
  );
}

function buildOtlpSpanExporter(
  req: ExporterRequest,
  options: WorkersExporterOptions | undefined,
  env: OtelEnv,
  inheritEnv: boolean,
  name: string,
  recordFailure: (signal: OtlpSignal, exporterName: string, err: unknown) => void,
): SpanExporter {
  return build("span exporter", () => {
    const protocol = options?.protocol ?? req.config.protocol.traces;
    const json = protocol === "http/json";
    return new FetchOtlpExporter<ReadableSpan[]>(
      resolveExporterSettings("traces", options, env, inheritEnv),
      json ? JSON_TYPE : PROTOBUF,
      json ? JsonTraceSerializer : ProtobufTraceSerializer,
      "traces",
      undefined,
      (err) => recordFailure("traces", name, err),
      !inheritEnv,
    );
  });
}

function buildOtlpLogExporter(
  req: ExporterRequest,
  options: WorkersExporterOptions | undefined,
  env: OtelEnv,
  inheritEnv: boolean,
  name: string,
  recordFailure: (signal: OtlpSignal, exporterName: string, err: unknown) => void,
): LogRecordExporter {
  return build("log exporter", () => {
    const protocol = options?.protocol ?? req.config.protocol.logs;
    const json = protocol === "http/json";
    return new FetchOtlpExporter<ReadableLogRecord[]>(
      resolveExporterSettings("logs", options, env, inheritEnv),
      json ? JSON_TYPE : PROTOBUF,
      json ? JsonLogsSerializer : ProtobufLogsSerializer,
      "logs",
      undefined,
      (err) => recordFailure("logs", name, err),
      !inheritEnv,
    );
  });
}

function buildOtlpMetricReader(
  req: ExporterRequest,
  options: WorkersExporterOptions | undefined,
  env: OtelEnv,
  inheritEnv: boolean,
  metricsFlushIntervalMillis: number,
  name: string,
  recordFailure: (signal: OtlpSignal, exporterName: string, err: unknown) => void,
): FlushMetricReader {
  return build("metric reader", () => {
    const protocol = options?.protocol ?? req.config.protocol.metrics;
    const json = protocol === "http/json";
    const resolved = resolveExporterSettings("metrics", options, env, inheritEnv);
    const preference = resolved.temporalityPreference ?? "cumulative";
    const stripIdentity =
      options?.stripIsolateIdentity !== undefined
        ? options.stripIsolateIdentity
        : options?.temporalityPreference === "delta";
    if (stripIdentity && preference !== "delta") {
      throw new O11yError(
        "INVALID_OPTION",
        `o11y: stripIsolateIdentity requires delta temporality (got ${JSON.stringify(preference)})`,
      );
    }
    const inner = new FetchOtlpMetricExporter(
      resolved,
      json ? JSON_TYPE : PROTOBUF,
      json ? OtlpJsonMetricsSerializer : OtlpProtobufMetricsSerializer,
      preference,
      stripIdentity,
      (err) => recordFailure("metrics", name, err),
      !inheritEnv,
    );
    return new FlushMetricReader({
      exporter: exemplarMetricExporter(inner, req.exemplars),
      exemplars: req.exemplars,
      intervalMillis: metricsFlushIntervalMillis,
      timeoutMillis: req.config.metricExport.timeoutMillis,
    });
  });
}

function spanExporter(
  req: ExporterRequest,
  config: WorkersExportConfig,
  recordFailure: (signal: OtlpSignal, exporterName: string, err: unknown) => void,
): SpanExporter | undefined {
  const { traces } = req.config;
  if (traces === "console") return new ConsoleSpanExporter();
  if (traces !== "otlp") return undefined;
  return buildOtlpSpanExporter(
    req,
    config.exporter,
    config.env,
    true,
    exporterNameOf(config.exporter, "primary"),
    recordFailure,
  );
}

function logExporter(
  req: ExporterRequest,
  config: WorkersExportConfig,
  recordFailure: (signal: OtlpSignal, exporterName: string, err: unknown) => void,
): LogRecordExporter | undefined {
  const { logs } = req.config;
  if (logs === "console") return new ConsoleLogRecordExporter();
  if (logs !== "otlp") return undefined;
  return buildOtlpLogExporter(
    req,
    config.exporter,
    config.env,
    true,
    exporterNameOf(config.exporter, "primary"),
    recordFailure,
  );
}

function metricReader(
  req: ExporterRequest,
  config: WorkersExportConfig,
  recordFailure: (signal: OtlpSignal, exporterName: string, err: unknown) => void,
): FlushMetricReader | undefined {
  const { metrics, metricExport } = req.config;
  if (metrics === "console") {
    return build(
      "metric reader",
      () =>
        new FlushMetricReader({
          exporter: exemplarMetricExporter(
            new ConsoleMetricExporter({ temporalitySelector: () => AggregationTemporality.CUMULATIVE }),
            req.exemplars,
          ),
          exemplars: req.exemplars,
          intervalMillis: config.metricsFlushIntervalMillis,
          timeoutMillis: metricExport.timeoutMillis,
        }),
    );
  }
  if (metrics !== "otlp") return undefined;
  return buildOtlpMetricReader(
    req,
    config.exporter,
    config.env,
    true,
    config.metricsFlushIntervalMillis,
    exporterNameOf(config.exporter, "primary"),
    recordFailure,
  );
}

/** Builds the primary and additional exporters for every signal routed to "otlp" or "console". */
export function buildExporters(req: ExporterRequest, config: WorkersExportConfig): ExporterSet {
  validateExporterOptions(config.exporter, "exporter");
  const extras = config.additionalExporters ?? [];
  for (let index = 0; index < extras.length; index++) {
    validateExporterOptions(extras[index], `additionalExporters[${index}]`);
  }

  const recordFailure = createFailureRecorder(req);
  const spans = spanExporter(req, config, recordFailure);
  const reader = metricReader(req, config, recordFailure);
  const logs = logExporter(req, config, recordFailure);

  const additionalSpanExporters: SpanExporter[] = [];
  const additionalMetricReaders: FlushMetricReader[] = [];
  const additionalLogExporters: LogRecordExporter[] = [];

  extras.forEach((extra, index) => {
    const name = exporterNameOf(extra, `additional-${index}`);
    if (req.config.traces === "otlp") {
      additionalSpanExporters.push(buildOtlpSpanExporter(req, extra, config.env, false, name, recordFailure));
    }
    if (req.config.metrics === "otlp") {
      additionalMetricReaders.push(
        buildOtlpMetricReader(
          req,
          extra,
          config.env,
          false,
          config.metricsFlushIntervalMillis,
          name,
          recordFailure,
        ),
      );
    }
    if (req.config.logs === "otlp") {
      additionalLogExporters.push(buildOtlpLogExporter(req, extra, config.env, false, name, recordFailure));
    }
  });

  return {
    ...(spans === undefined ? {} : { spanExporter: spans }),
    ...(additionalSpanExporters.length === 0 ? {} : { additionalSpanExporters }),
    ...(reader === undefined ? {} : { metricReader: reader }),
    ...(additionalMetricReaders.length === 0 ? {} : { additionalMetricReaders }),
    ...(logs === undefined ? {} : { logExporter: logs }),
    ...(additionalLogExporters.length === 0 ? {} : { additionalLogExporters }),
  };
}
