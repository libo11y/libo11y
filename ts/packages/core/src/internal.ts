/**
 * @libo11y/core/internal: shared OTLP transport policy and propagation metadata contracts for
 * workspace runtime packages (@libo11y/server, @libo11y/web, @libo11y/react-native, @libo11y/rum,
 * @libo11y/workers, @libo11y/effect). Internal entry point with no public SemVer promise.
 */

export {
  baggageAttributesOf,
  getBaggageAttributes,
  isValidBaggageKey,
  setBaggageEntries,
  stripBaggageFromContext,
} from "./baggage-attributes.ts";
export type { BatchOptions, ResolvedConfig, SignalRoute } from "./config.ts";
export {
  type ExemplarFilter,
  type ExemplarKind,
  type ExemplarMeasurement,
  type ExemplarStore,
  type ExemplarStoreOptions,
  hasPendingExemplars,
  type ResourceMetricsWithExemplars,
} from "./exemplars.ts";
export { type AbortHandle, combineAbortSignals, timeoutSignal } from "./internal/abort.ts";
export {
  FLUSH_SCOPE_SYMBOL,
  type FlushScopeRunner,
  getFlushScope,
  setFlushScope,
} from "./internal/flush-scope.ts";
export {
  getLogProcessorFactory,
  LOG_PROCESSOR_SYMBOL,
  type LogProcessorFactory,
  setLogProcessorFactory,
} from "./internal/log-processor.ts";
export { canGzip, gzipBytes } from "./internal/otlp-compress.ts";
export {
  DEFAULT_OTLP_TIMEOUT_MILLIS,
  joinOtlpSignalPath,
  type OtlpCompression,
  type OtlpCompressionParseMode,
  type OtlpEnv,
  type OtlpEnvProfile,
  type OtlpHeaderParseMode,
  type OtlpSignal,
  type OtlpSignalOptions,
  type OtlpSignalOverride,
  type OtlpTemporalityPreference,
  parseOtlpHeaders,
  type ResolvedOtlpSignalConfig,
  resolveOtlpSignalConfig,
} from "./internal/otlp-env.ts";
export {
  inspectPartialSuccess,
  MAX_PARTIAL_SUCCESS_BODY_BYTES,
  type PartialSuccessInfo,
  readBoundedResponseBytes,
} from "./internal/otlp-response.ts";
export {
  type BackoffPolicy,
  clampTimerMillis,
  classifyHttpStatus,
  computeBackoff,
  type HttpStatusClassification,
  type HttpStatusPolicy,
  MAX_TIMER_MILLIS,
  nextRetryDelay,
  type OtlpAttemptResult,
  type OtlpRetryPolicy,
  parseRetryAfter,
  type RetryAfterParseMode,
  type RetryTimers,
  retryOtlpSend,
} from "./internal/otlp-retry.ts";
export {
  getPropagationConfig,
  PROPAGATION_SYMBOL,
  type PropagationConfig,
  type PropagationRuntime,
  setPropagationConfig,
} from "./internal/propagation.ts";
export { registerSelfMeterProvider, selfMeterProviderFor } from "./internal/self-metrics.ts";
export type { LogAttributes, LogLevel, LogValue } from "./log-values.ts";
export type { Logger } from "./logger.ts";
export type {
  ExporterRequest,
  ExporterSet,
  Platform,
  PlatformConsole,
  RecordingGate,
  ResourceLayers,
  RuntimeMetrics,
} from "./platform.ts";
export {
  extractRpcContext,
  injectRpcContext,
  isRpcContextArgument,
  NON_RPC_METHODS,
  RPC_CONTEXT_KEY,
  type RpcContextArgument,
  takeRpcContext,
} from "./rpc-context.ts";
export type { LifecycleOptions, Signal, SignalReport, Telemetry } from "./telemetry.ts";
