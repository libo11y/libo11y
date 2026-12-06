/**
 * The exporters for each signal core routes to otlp or console.
 *
 * An OTLP exporter is upstream's OTLPExporterBase (OTLPMetricExporterBase for metrics) over
 * upstream's export delegate, configured by @libo11y/core/internal's resolveOtlpSignalConfig as the
 * sole owner of url, headers, compression, timeoutMillis, protocol, and temporalityPreference.
 * Upstream's convertLegacyHttpOptions is called only for its Node TLS/mTLS agentFactory
 * (OTEL_EXPORTER_OTLP_*_CERTIFICATE / CLIENT_*). The transport is libo11y's (otlp-transport.ts),
 * because upstream's cannot be stopped: shutdown() ends what is still in flight, so an exporter
 * never keeps an exiting process alive.
 *
 * The metric exporter takes libo11y's serializers, which write exemplars: protobuf from core/edge,
 * JSON from core. Both metric routes wrap the exporter with exemplarMetricExporter, so each
 * collection carries the exemplar store's samples.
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
  joinOtlpSignalPath,
  type OtlpEnvProfile,
  type OtlpSignal,
  type OtlpTemporalityPreference,
  resolveOtlpSignalConfig,
} from "@libo11y/core/internal";
import {
  AggregationTemporalityPreference,
  OTLPMetricExporterBase,
} from "@opentelemetry/exporter-metrics-otlp-http";
import {
  createOtlpNetworkExportDelegate,
  type IOtlpExportDelegate,
  OTLPExporterBase,
} from "@opentelemetry/otlp-exporter-base";
import {
  convertLegacyHttpOptions,
  createOtlpHttpExporterMetrics,
} from "@opentelemetry/otlp-exporter-base/node-http";
import {
  type IExporterMetricsHelper,
  type ISerializer,
  JsonLogsSerializer,
  JsonTraceSerializer,
  LogsExporterMetricsHelper,
  MetricsExporterMetricsHelper,
  ProtobufLogsSerializer,
  ProtobufTraceSerializer,
  TraceExporterMetricsHelper,
} from "@opentelemetry/otlp-transformer";
import {
  ConsoleLogRecordExporter,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {
  ConsoleMetricExporter,
  type IMetricReader,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { ConsoleSpanExporter, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import {
  type AbortableTransport,
  createHttpTransport,
  type HttpTransportParameters,
} from "./otlp-transport.ts";

/** The otel.component.type upstream's OTLP HTTP exporters report. */
const SPAN_EXPORTER_COMPONENT = "otlp_http_span_exporter";
const METRIC_EXPORTER_COMPONENT = "otlp_http_metric_exporter";
const LOG_EXPORTER_COMPONENT = "otlp_http_log_exporter";

const PROTOBUF = "application/x-protobuf";
const JSON_TYPE = "application/json";
const DEFAULT_SERVER_ENDPOINT = "http://localhost:4318";
const DEFAULT_CONCURRENCY_LIMIT = 30;

const SERVER_PROFILE: OtlpEnvProfile = {
  envKeys: "full",
  urlMode: "standard",
  timeoutParseMode: "upstream-number",
  headerParseMode: "upstream-baggage",
  compressionParseMode: "case-sensitive",
  defaultEndpoint: DEFAULT_SERVER_ENDPOINT,
  defaultCompression: "none",
  defaultProtocol: "http/protobuf",
};

type ExporterKind = "span exporter" | "metric reader" | "log exporter";

// build runs a constructor and reports a failure as Go's "o11y: building <kind>: %w".
function build<T>(kind: ExporterKind, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw new O11yError(
      "EXPORTER",
      `o11y: building ${kind}: ${err instanceof Error ? err.message : String(err)}`,
      {
        cause: err,
      },
    );
  }
}

/** One signal's OTLP export: upstream's delegate over a transport that can be stopped. */
interface OtlpExport<Internal> {
  readonly delegate: IOtlpExportDelegate<Internal>;
  readonly transport: AbortableTransport;
  readonly temporalityPreference: OtlpTemporalityPreference;
}

function toAggregationTemporalityPreference(
  pref: OtlpTemporalityPreference,
): AggregationTemporalityPreference {
  switch (pref) {
    case "delta":
      return AggregationTemporalityPreference.DELTA;
    case "lowmemory":
      return AggregationTemporalityPreference.LOWMEMORY;
    default:
      return AggregationTemporalityPreference.CUMULATIVE;
  }
}

/**
 * Builds the export delegate for a signal: resolveOtlpSignalConfig owns url, headers, compression,
 * timeoutMillis, protocol, and temporalityPreference; upstream's convertLegacyHttpOptions supplies
 * only the Node TLS/mTLS agentFactory.
 */
function otlpExport<Internal, Response>(
  signal: OtlpSignal,
  path: string,
  contentType: string,
  serializer: ISerializer<Internal, Response>,
  component: string,
  metricsHelper: IExporterMetricsHelper<Internal>,
): OtlpExport<Internal> {
  const resolved = resolveOtlpSignalConfig(signal, {}, process.env, SERVER_PROFILE);
  const url = resolved.url ?? joinOtlpSignalPath(DEFAULT_SERVER_ENDPOINT, signal);
  const { agentFactory } = convertLegacyHttpOptions({}, signal.toUpperCase(), path, {});
  const headers = { ...resolved.headers, "Content-Type": contentType };
  const transportParams: HttpTransportParameters = {
    url,
    headers: async () => ({ ...headers }),
    compression: resolved.compression,
    agentFactory,
  };
  const transport = createHttpTransport(transportParams);
  const delegate = createOtlpNetworkExportDelegate(
    {
      timeoutMillis: resolved.timeoutMillis,
      concurrencyLimit: DEFAULT_CONCURRENCY_LIMIT,
      compression: resolved.compression,
    },
    serializer,
    createOtlpHttpExporterMetrics(component, metricsHelper, url, undefined),
    transport,
  );
  return { delegate, transport, temporalityPreference: resolved.temporalityPreference };
}

// stop ends an exporter. Upstream's shutdown waits for the exports in flight, which is what keeps
// an exiting process alive when the collector does not answer. This one ends them first: whoever
// stops an exporter has flushed it, or has run out of time to.
async function stop(transport: AbortableTransport, shutdown: () => Promise<void>): Promise<void> {
  transport.abort();
  await shutdown();
}

/** Upstream's OTLP exporter for spans or log records, over a transport that shutdown() stops. */
class OtlpExporter<Internal> extends OTLPExporterBase<Internal> {
  private readonly transport: AbortableTransport;

  constructor(otlp: OtlpExport<Internal>) {
    super(otlp.delegate);
    this.transport = otlp.transport;
  }

  override shutdown(): Promise<void> {
    return stop(this.transport, () => super.shutdown());
  }
}

/**
 * Upstream's OTLP metric exporter base, configured with the resolved temporality preference, over
 * a transport that shutdown() stops.
 */
class OtlpMetricExporter extends OTLPMetricExporterBase {
  private readonly transport: AbortableTransport;

  constructor(otlp: OtlpExport<ResourceMetrics>) {
    super(otlp.delegate, {
      temporalityPreference: toAggregationTemporalityPreference(otlp.temporalityPreference),
    });
    this.transport = otlp.transport;
  }

  override shutdown(): Promise<void> {
    return stop(this.transport, () => super.shutdown());
  }
}

/** The OTLP metric exporter for protocol, with libo11y's serializer, which writes exemplars. */
function otlpMetricExporter(protocol: string): PushMetricExporter {
  const protobuf = protocol === "http/protobuf";
  return new OtlpMetricExporter(
    otlpExport(
      "metrics",
      "v1/metrics",
      protobuf ? PROTOBUF : JSON_TYPE,
      protobuf ? OtlpProtobufMetricsSerializer : OtlpJsonMetricsSerializer,
      METRIC_EXPORTER_COMPONENT,
      MetricsExporterMetricsHelper,
    ),
  );
}

function spanExporter(req: ExporterRequest): SpanExporter | undefined {
  const { traces, protocol } = req.config;
  if (traces === "console") return new ConsoleSpanExporter();
  if (traces !== "otlp") return undefined;
  return build("span exporter", () => {
    const json = protocol.traces === "http/json";
    return new OtlpExporter<ReadableSpan[]>(
      otlpExport(
        "traces",
        "v1/traces",
        json ? JSON_TYPE : PROTOBUF,
        json ? JsonTraceSerializer : ProtobufTraceSerializer,
        SPAN_EXPORTER_COMPONENT,
        TraceExporterMetricsHelper,
      ),
    );
  });
}

function logExporter(req: ExporterRequest): LogRecordExporter | undefined {
  const { logs, protocol } = req.config;
  if (logs === "console") return new ConsoleLogRecordExporter();
  if (logs !== "otlp") return undefined;
  return build("log exporter", () => {
    const json = protocol.logs === "http/json";
    return new OtlpExporter<ReadableLogRecord[]>(
      otlpExport(
        "logs",
        "v1/logs",
        json ? JSON_TYPE : PROTOBUF,
        json ? JsonLogsSerializer : ProtobufLogsSerializer,
        LOG_EXPORTER_COMPONENT,
        LogsExporterMetricsHelper,
      ),
    );
  });
}

function metricReader(req: ExporterRequest): IMetricReader | undefined {
  const { metrics, protocol, metricExport } = req.config;
  if (metrics !== "otlp" && metrics !== "console") return undefined;
  return build("metric reader", () => {
    const inner = metrics === "console" ? new ConsoleMetricExporter() : otlpMetricExporter(protocol.metrics);
    // PeriodicExportingMetricReader refuses a timeout above the interval; sdk-node clamps it.
    const exportIntervalMillis = metricExport.intervalMillis;
    const exportTimeoutMillis = Math.min(metricExport.timeoutMillis, exportIntervalMillis);
    return new PeriodicExportingMetricReader({
      exporter: exemplarMetricExporter(inner, req.exemplars),
      exportIntervalMillis,
      exportTimeoutMillis,
    });
  });
}

/** Builds the exporters for every signal the configuration routes to "otlp" or "console". */
export function buildExporters(req: ExporterRequest): ExporterSet {
  const spans = spanExporter(req);
  const reader = metricReader(req);
  const logs = logExporter(req);
  return {
    ...(spans === undefined ? {} : { spanExporter: spans }),
    ...(reader === undefined ? {} : { metricReader: reader }),
    ...(logs === undefined ? {} : { logExporter: logs }),
  };
}
