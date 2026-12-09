/**
 * The libo11y platform for Cloudflare Workers and Durable Objects (workerd): setup memoized per
 * isolate, OTLP/HTTP export with bounded retry over fetch or a binding's fetch, the
 * AsyncLocalStorage context, dirty-aware snapshot-diffing metrics exported on flush, flushing
 * through waitUntil, composable Workers/DO/alarm/scheduled/queue tracing primitives, and the
 * authenticated RUM gateway proxy helper. Needs the nodejs_compat (or nodejs_als) flag for
 * node:async_hooks.
 */

export {
  type Carrier,
  currentTenant,
  getBaggageValue,
  type LifecycleOptions,
  type Logger,
  O11yError,
  type O11yErrorCode,
  type SignalReport,
  stripBaggageFromContext,
  stripBaggageHeader,
  type Telemetry,
  type TelemetryOptions,
  withBaggage,
  withTenant,
} from "@libo11y/core";
export {
  type AttachQueueCarrierOptions,
  attachQueueCarrier,
  type BatchQueueMessagesOptions,
  batchQueueMessages,
  DEFAULT_CARRIER_FIELD,
  DEFAULT_QUEUE_BATCH_MAX_BYTES,
  DEFAULT_QUEUE_MESSAGE_MAX_BYTES,
  type ExtractQueueCarrierOptions,
  extractQueueCarrier,
  type FetchOptions,
  instrumentFetch,
  instrumentServe,
  type ServeOptions,
  setRoute,
  stripBaggageFromRequest,
  type TrustBoundary,
} from "@libo11y/core/edge";
export {
  enrichDurableObjectSpan,
  type TraceAlarmOptions,
  type TraceQueueBatchOptions,
  type TraceRpcMethodOptions,
  type TraceScheduledOptions,
  type TraceSpanOptions,
  type TraceStubOptions,
  traceAlarm,
  traceDurableObjectCall,
  traceDurableObjectMethod,
  traceDurableObjectMethods,
  traceDurableObjectStub,
  traceQueueBatch,
  traceRpcMethod,
  traceRpcMethods,
  traceScheduled,
  traceServiceBinding,
  type WorkerMessageBatch,
  type WorkerScheduledController,
} from "./adapters.ts";
export { createContextManager } from "./context.ts";
export {
  METRIC_EXPORT_FAILURES,
  type MetricsTemporalityPreference,
  type WorkersExporterOptions,
  type WorkersFetch,
} from "./exporters.ts";
export { scheduleFlush, type WaitUntil, type WorkersFlushOptions } from "./flush.ts";
export {
  type InstrumentOptions,
  instrument,
  type WorkerHandler,
  type WorkersTrustBoundary,
} from "./instrument.ts";
export {
  DEFAULT_INSTRUMENT_METRICS_FLUSH_INTERVAL_MILLIS,
  DEFAULT_METRICS_FLUSH_INTERVAL_MILLIS,
  type WorkersPlatformOptions,
  workersPlatform,
} from "./platform.ts";
export {
  buildRumUpstreamRequest,
  createRumProxy,
  DEFAULT_RUM_PROXY_PREFIX,
  DEFAULT_TRUSTED_EDGE_HEADER,
  isRumProxyPath,
  proxyRum,
  type RumProxyOptions,
  type RumTrustedEdgeOptions,
} from "./rum-proxy.ts";
export { createTelemetry, setup, type WorkersOptions } from "./setup.ts";
export { VERSION } from "./version.ts";
