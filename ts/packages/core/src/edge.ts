/**
 * @libo11y/core/edge: fetch-standard HTTP instrumentation (instrumentServe, instrumentFetch,
 * setRoute), the OTLP/protobuf metrics serializer with exemplars, and single-owner Cloudflare
 * Workers/DO/alarm/scheduled/queue span conventions and byte-aware queue Carrier codec.
 *
 * Imports zero Node builtins and reads no process global so edge runtimes (Cloudflare Workers,
 * Deno, Bun, Node) can bundle it cleanly. Browser packages never import this subpath.
 */

export type { Carrier } from "./detached.ts";
export { type FetchOptions, instrumentFetch } from "./edge/fetch.ts";
export { OtlpProtobufMetricsSerializer } from "./edge/otlp-proto-metrics.ts";
export {
  captureRpcCarrier,
  extractRpcCarrierContext,
  isRpcCarrierEnvelope,
  MIN_RPC_CARRIER_SECRET_BYTES,
  makeRpcCarrierEnvelope,
  RPC_CARRIER_ENVELOPE_KEY,
  type RpcCarrierBinding,
  type RpcCarrierEnvelope,
  stripRpcCarrierFromArgs,
  validateRpcCarrierSecret,
  verifyRpcCarrierEnvelope,
} from "./edge/rpc-carrier.ts";
export { instrumentServe, type ServeOptions, setRoute } from "./edge/serve.ts";
export { stripTenantBaggage, type TrustBoundary } from "./edge/tenant-edge.ts";
export {
  type AttachQueueCarrierOptions,
  alarmSpanSpec,
  attachQueueCarrier,
  type BatchQueueMessagesOptions,
  batchQueueMessages,
  DEFAULT_CARRIER_FIELD,
  DEFAULT_QUEUE_BATCH_MAX_BYTES,
  DEFAULT_QUEUE_MESSAGE_MAX_BYTES,
  durableObjectEnrichAttributes,
  durableObjectSpanSpec,
  type ExtractQueueCarrierOptions,
  extractQueueCarrier,
  queueBatchSpanSpec,
  type ScheduledSpanOptions,
  type SpanSpec,
  scheduledSpanSpec,
  serviceBindingRpcSpanSpec,
} from "./edge/workers-conventions.ts";
export type { ResourceMetricsWithExemplars } from "./exemplars.ts";
export type { LogAttributes, LogLevel, LogValue } from "./log-values.ts";
export type { Logger } from "./logger.ts";
export type { LifecycleOptions, Signal, SignalReport, Telemetry } from "./telemetry.ts";
export {
  currentTenant,
  stripBaggageHeader,
  stripTenantFromContext,
  type WithTenantOptions,
  withTenant,
} from "./tenant.ts";
