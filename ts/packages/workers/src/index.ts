/**
 * The libo11y platform for Cloudflare Workers and Durable Objects (workerd): setup memoized per
 * isolate, OTLP/HTTP export over fetch or a binding's fetch, the AsyncLocalStorage context, metrics
 * exported on flush, flushing through waitUntil, and spans for fetch, queue and scheduled handlers.
 * It needs the nodejs_compat (or nodejs_als) compatibility flag for node:async_hooks.
 */

export {
  type LifecycleOptions,
  type Logger,
  O11yError,
  type O11yErrorCode,
  type SignalReport,
  type Telemetry,
  type TelemetryOptions,
} from "@libo11y/core";
export {
  type FetchOptions,
  instrumentFetch,
  instrumentServe,
  type ServeOptions,
  setRoute,
} from "@libo11y/server/edge";
export { createContextManager } from "./context.ts";
export type { WorkersExporterOptions, WorkersFetch } from "./exporters.ts";
export { scheduleFlush, type WaitUntil } from "./flush.ts";
export {
  type InstrumentOptions,
  instrument,
  type WorkerHandler,
  type WorkerMessageBatch,
  type WorkerScheduledController,
} from "./instrument.ts";
export {
  DEFAULT_METRICS_FLUSH_INTERVAL_MILLIS,
  type WorkersPlatformOptions,
  workersPlatform,
} from "./platform.ts";
export { createTelemetry, setup, type WorkersOptions } from "./setup.ts";
export { VERSION } from "./version.ts";
