/**
 * The layers that join an Effect program to a libo11y telemetry: the tracer, the logger and the
 * metrics bridge together, with the telemetry itself as a service so flush can reach it.
 */
import type * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import type { LifecycleOptions, SignalReport, Telemetry } from "@libo11y/core";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { loggerLayer } from "./logger.ts";
import { metricsLayer } from "./metrics.ts";
import { type SqlLayerOptions, tracerLayer } from "./tracer.ts";

/** The identifier of the Libo11yTelemetry service in an Effect context. */
export interface Libo11yTelemetry {
  readonly "~@libo11y/effect/Libo11yTelemetry": "~@libo11y/effect/Libo11yTelemetry";
}

/** The libo11y telemetry an Effect program reports to, as layer and layerScoped provide it. */
export const Libo11yTelemetry: Context.Service<Libo11yTelemetry, Telemetry> = Context.Service<
  Libo11yTelemetry,
  Telemetry
>("@libo11y/effect/Libo11yTelemetry");

/** Options for layer and layerScoped. */
export interface LayerOptions {
  /**
   * How the libo11y logger joins Effect's loggers. "replace" (the default) installs it alone: it
   * has a console sink of its own, so Effect's default console logger would print every record a
   * second time. "merge" keeps the loggers already installed beside it. "none" installs no logger.
   */
  readonly logger?: "replace" | "merge" | "none";
  /** Bridge Effect metrics to the telemetry's meter provider. Default true. */
  readonly metrics?: boolean;
  /** Optional SQL span parenting behavior (e.g. `{ parentConnectSpans: true }` for `@effect/sql-pg`). */
  readonly sql?: SqlLayerOptions;
}

/** What layer provides: the telemetry, and the OtelTracer service of `@effect/opentelemetry`. */
export type Libo11yServices = Libo11yTelemetry | OtelTracer.OtelTracer;

/**
 * A layer that reports an Effect program to telemetry: the Effect Tracer over its tracer provider,
 * the Effect Logger over its logger (replacing Effect's default logger unless options.logger says
 * otherwise) and Effect metrics on its meter provider. The telemetry is set up and shut down by
 * its owner; layerScoped owns it instead.
 */
export function layer(telemetry: Telemetry, options: LayerOptions = {}): Layer.Layer<Libo11yServices> {
  const service = Layer.succeed(Libo11yTelemetry, telemetry);
  const tracer = tracerLayer(telemetry, options.sql === undefined ? undefined : { sql: options.sql });
  const logger =
    options.logger === "none"
      ? Layer.empty
      : loggerLayer(telemetry, { mergeWithExisting: options.logger === "merge" });
  const metrics = options.metrics === false ? Layer.empty : metricsLayer(telemetry);
  return Layer.mergeAll(service, tracer, logger, metrics);
}

/** Options for layerScoped. */
export interface ScopedLayerOptions extends LayerOptions {
  /** The deadline of the shutdown when the scope closes. Default core's, 5000 ms. */
  readonly shutdown?: LifecycleOptions;
}

/**
 * A layer that sets telemetry up with acquire, such as `() => setup({ ... })` from
 * `@libo11y/server` or `@libo11y/workers`, reports the program to it as layer does, and shuts it down
 * when the layer's scope closes. A setup that rejects fails the layer with Cause.UnknownError,
 * whose cause is the O11yError, and the program decides whether to carry on without telemetry.
 */
export function layerScoped(
  acquire: () => Promise<Telemetry>,
  options: ScopedLayerOptions = {},
): Layer.Layer<Libo11yServices, Cause.UnknownError> {
  const telemetry = Effect.acquireRelease(
    Effect.tryPromise(() => acquire()),
    (t) => Effect.promise(() => t.shutdown(options.shutdown)),
  );
  return Layer.unwrap(Effect.map(telemetry, (t) => layer(t, options)));
}

/** Exports everything the telemetry has buffered, with options' deadline. Never fails. */
export function flushWith(options?: LifecycleOptions): Effect.Effect<SignalReport, never, Libo11yTelemetry> {
  return Effect.flatMap(Effect.service(Libo11yTelemetry), (t) => Effect.promise(() => t.forceFlush(options)));
}

/** Exports everything the telemetry has buffered, with core's default deadline. Never fails. */
export const flush: Effect.Effect<SignalReport, never, Libo11yTelemetry> = flushWith();
