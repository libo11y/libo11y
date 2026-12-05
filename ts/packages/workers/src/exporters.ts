/**
 * OTLP/HTTP export over fetch, for each signal core routes to otlp or console.
 *
 * A Worker has no sockets of its own, so every export is one fetch: through the global fetch by
 * default, or through the function WorkersExporterOptions.fetch names, such as a service binding's
 * or a Workers VPC binding's, which reach a collector the public internet cannot. The bodies are
 * upstream's serializers (otlp-transformer) for spans and logs, and libo11y's for metrics, which
 * write exemplars. Each export has a deadline and can be stopped. An export never throws: a failure
 * is handed to the result callback, where core's export watch reports it.
 *
 * The configuration of each signal is its option, then its OTEL_EXPORTER_OTLP_<SIGNAL>_* variable,
 * then the shared OTEL_EXPORTER_OTLP_* variable, then the default.
 */
import {
  type ExporterRequest,
  type ExporterSet,
  exemplarMetricExporter,
  O11yError,
  OtlpJsonMetricsSerializer,
} from "@libo11y/core";
import { OtlpProtobufMetricsSerializer } from "@libo11y/server/edge";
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
import { type OtelEnv, parseKeyValues } from "./env.ts";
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

type SignalName = "traces" | "metrics" | "logs";

/** One signal's resolved export settings. */
export interface SignalExport {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly compression: "gzip" | "none";
  readonly timeoutMillis: number;
  readonly fetch: WorkersFetch;
}

const DEFAULT_ENDPOINT = "http://localhost:4318";
const DEFAULT_TIMEOUT_MILLIS = 10000;
const PROTOBUF = "application/x-protobuf";
const JSON_TYPE = "application/json";

function envValue(env: OtelEnv, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
}

function given(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v === undefined || v === "" ? undefined : v;
}

/** Appends a signal path to a base URL as the OTLP exporter specification says. */
export function signalUrl(base: string, signal: SignalName): string {
  return `${base.endsWith("/") ? base : `${base}/`}v1/${signal}`;
}

function compressionFrom(value: string | undefined): "gzip" | "none" | undefined {
  const v = value?.trim().toLowerCase();
  if (v === "gzip" || v === "none") return v;
  return undefined;
}

function timeoutFrom(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]+$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

function globalFetch(request: Request): Promise<Response> {
  return fetch(request);
}

/** Resolves one signal's export settings: option, then signal variable, then shared variable, then default. */
export function resolveSignalExport(
  signal: SignalName,
  options: WorkersExporterOptions | undefined,
  env: OtelEnv,
): SignalExport {
  const upper = signal.toUpperCase();
  const own = given(
    signal === "traces"
      ? options?.tracesEndpoint
      : signal === "metrics"
        ? options?.metricsEndpoint
        : options?.logsEndpoint,
  );
  const base = given(options?.endpoint);
  const url =
    own ??
    (base === undefined ? undefined : signalUrl(base, signal)) ??
    envValue(env, `OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`) ??
    signalUrl(envValue(env, "OTEL_EXPORTER_OTLP_ENDPOINT") ?? DEFAULT_ENDPOINT, signal);
  const headers: Record<string, string> = {
    ...parseKeyValues(env.OTEL_EXPORTER_OTLP_HEADERS),
    ...parseKeyValues(env[`OTEL_EXPORTER_OTLP_${upper}_HEADERS`]),
    ...(options?.headers ?? {}),
  };
  const compression =
    compressionFrom(options?.compression) ??
    compressionFrom(env[`OTEL_EXPORTER_OTLP_${upper}_COMPRESSION`]) ??
    compressionFrom(env.OTEL_EXPORTER_OTLP_COMPRESSION) ??
    "none";
  const optionTimeout = options?.timeoutMillis;
  const timeoutMillis =
    (typeof optionTimeout === "number" && Number.isFinite(optionTimeout) && optionTimeout >= 0
      ? optionTimeout
      : undefined) ??
    timeoutFrom(env[`OTEL_EXPORTER_OTLP_${upper}_TIMEOUT`]) ??
    timeoutFrom(env.OTEL_EXPORTER_OTLP_TIMEOUT) ??
    DEFAULT_TIMEOUT_MILLIS;
  return { url, headers, compression, timeoutMillis, fetch: options?.fetch ?? globalFetch };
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

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function failed(error: unknown): ExportResult {
  return { code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error(String(error)) };
}

/**
 * Posts one signal's serialized batches over fetch. Every export has the signal's deadline;
 * shutdown() stops what is in flight and fails every later export. Nothing here throws to the
 * caller.
 */
export class FetchOtlpExporter<Internal> {
  private readonly settings: SignalExport;
  private readonly contentType: string;
  private readonly serializer: ISerializer<Internal, unknown>;
  private readonly inFlight = new Set<AbortController>();
  private stopped = false;

  constructor(settings: SignalExport, contentType: string, serializer: ISerializer<Internal, unknown>) {
    this.settings = settings;
    this.contentType = contentType;
    this.serializer = serializer;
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
    const controller = new AbortController();
    this.inFlight.add(controller);
    const timer = setTimeout(
      () => controller.abort(new OtlpTimeoutError("o11y: the export did not finish before its deadline")),
      timeoutMillis,
    );
    try {
      const payload = compression === "gzip" ? await gzip(body) : body;
      const h = new Headers(headers);
      h.set("content-type", this.contentType);
      if (compression === "gzip") h.set("content-encoding", "gzip");
      const request = new Request(url, {
        method: "POST",
        headers: h,
        body: payload as Uint8Array<ArrayBuffer>,
        signal: controller.signal,
      });
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      });
      // A binding's fetch may not honor the signal, so the deadline also races it.
      const response = await Promise.race([send(request), aborted]);
      try {
        await response.body?.cancel();
      } catch {
        // The body is not needed; a failure to release it changes nothing.
      }
      if (response.status < 200 || response.status > 299) throw new OtlpHttpError(response.status);
    } finally {
      clearTimeout(timer);
      this.inFlight.delete(controller);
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
  private readonly preference: "cumulative" | "delta" | "lowmemory";

  constructor(
    settings: SignalExport,
    contentType: string,
    serializer: ISerializer<ResourceMetrics, unknown>,
    preference: "cumulative" | "delta" | "lowmemory",
  ) {
    super(settings, contentType, serializer);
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

function temporalityPreference(env: OtelEnv): "cumulative" | "delta" | "lowmemory" {
  const v = envValue(env, "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE")?.toLowerCase();
  return v === "delta" || v === "lowmemory" ? v : "cumulative";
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
    );
  });
}

function metricReader(req: ExporterRequest, config: WorkersExportConfig): FlushMetricReader | undefined {
  const { metrics, protocol, metricExport } = req.config;
  if (metrics !== "otlp" && metrics !== "console") return undefined;
  return build("metric reader", () => {
    const json = protocol.metrics === "http/json";
    const inner: PushMetricExporter =
      metrics === "console"
        ? new ConsoleMetricExporter({ temporalitySelector: () => AggregationTemporality.CUMULATIVE })
        : new FetchOtlpMetricExporter(
            resolveSignalExport("metrics", config.exporter, config.env),
            json ? JSON_TYPE : PROTOBUF,
            json ? OtlpJsonMetricsSerializer : OtlpProtobufMetricsSerializer,
            temporalityPreference(config.env),
          );
    return new FlushMetricReader({
      exporter: exemplarMetricExporter(inner, req.exemplars),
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
