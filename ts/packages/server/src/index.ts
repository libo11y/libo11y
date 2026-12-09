/**
 * The libo11y server platform for Bun and Node: AsyncLocalStorage context, resource detection, OTLP
 * exporters built from OTEL_* with exemplars, setup, application registry loading, signal handling,
 * runtime metrics, and HTTP server and client instrumentation.
 */

export {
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
  type FetchOptions,
  instrumentFetch,
  instrumentServe,
  OtlpProtobufMetricsSerializer,
  type ServeOptions,
  setRoute,
  stripBaggageFromRequest,
  type TrustBoundary,
} from "@libo11y/core/edge";
export { createContextManager } from "./context.ts";
export { serverPlatform } from "./platform.ts";
export { loadAppRegistry } from "./registry.ts";
export { createTelemetry, setup } from "./setup.ts";
export { type ShutdownOnSignalsOptions, shutdownOnSignals } from "./signals.ts";
