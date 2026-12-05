/**
 * The libo11y bridge for Effect 4. It wraps setup, not instrumentation: layers that report an
 * Effect program to a libo11y telemetry from any platform package (@libo11y/server,
 * @libo11y/workers, @libo11y/web), so Effect spans, logs and metrics are exported, correlated and
 * redacted with everything else the telemetry exports.
 */

export {
  flush,
  flushWith,
  type LayerOptions,
  type Libo11yServices,
  Libo11yTelemetry,
  layer,
  layerScoped,
  type ScopedLayerOptions,
} from "./layer.ts";
export { type LoggerLayerOptions, loggerLayer, makeLogger } from "./logger.ts";
export { metricsLayer } from "./metrics.ts";
export { tracerLayer } from "./tracer.ts";
export { VERSION } from "./version.ts";
