/**
 * instrument: a thin wrapper for a Worker's handler object. Each invocation sets telemetry up (once
 * per isolate), runs the handler inside a span, and flushes through waitUntil.
 *
 * - fetch runs through instrumentServe from @libo11y/core/edge unless `serve: false` is set (for
 *   framework HTTP servers such as Effect's HttpRouter that emit their own server spans while
 *   keeping isolate setup and waitUntil flushing).
 * - queue gets a CONSUMER span "process <queue>" via traceQueueBatch, automatically linking
 *   detached _o11y Carriers from batch messages, and flushes with forceMetrics: true.
 * - scheduled gets a SERVER span "scheduled <cron>" via traceScheduled and flushes with
 *   forceMetrics: true.
 *
 * When wrapping fetch with instrumentServe (serve !== false) and options.metricsFlushIntervalMillis
 * is unset, instrument defaults metricsFlushIntervalMillis to 15000 ms (batched HTTP RED metrics),
 * while queue and scheduled flushes force changed metrics immediately so mixed Workers never lose
 * queue or cron counts to the fetch throttle. When serve is false or the handler has no fetch,
 * setup()'s flush-on-change default (0) applies.
 *
 * The telemetry never fails an invocation: when setup fails, the handler runs without telemetry
 * and the failure is written once per isolate to console.warn.
 */
import type { Telemetry } from "@libo11y/core";
import { instrumentServe, type ServeOptions, stripBaggageFromRequest } from "@libo11y/core/edge";
import { getBaggageAttributes, stripBaggageFromContext } from "@libo11y/core/internal";
import { context } from "@opentelemetry/api";
import {
  traceQueueBatch,
  traceScheduled,
  type WorkerMessageBatch,
  type WorkerScheduledController,
} from "./adapters.ts";
import { scheduleFlush, type WaitUntil, type WorkersFlushOptions } from "./flush.ts";
import { DEFAULT_INSTRUMENT_METRICS_FLUSH_INTERVAL_MILLIS } from "./platform.ts";
import { setup, type WorkersOptions } from "./setup.ts";

export type { WorkerMessageBatch, WorkerScheduledController } from "./adapters.ts";

/**
 * The handlers instrument wraps, as a Worker's default export declares them. Every member is
 * optional; members it does not know pass through.
 */
export interface WorkerHandler<Env> {
  /** An HTTP request: a SERVER span through instrumentServe unless `serve: false`. */
  fetch?(request: Request, env: Env, ctx: WaitUntil): Response | Promise<Response>;
  /** A queue batch: a CONSUMER span "process <queue>" with extracted carrier links. */
  queue?(batch: WorkerMessageBatch, env: Env, ctx: WaitUntil): void | Promise<void>;
  /** A Cron Trigger: a SERVER span "scheduled <cron>". */
  scheduled?(controller: WorkerScheduledController, env: Env, ctx: WaitUntil): void | Promise<void>;
}

/**
 * Trust boundary for incoming HTTP requests handled by a Worker's `fetch` handler.
 *
 * - `"public"` (default): strips the inbound W3C baggage entries named by `stripBaggageKeys`
 *   (default: the telemetry's `baggageAttributes`) before anything reads them, keeping all other
 *   entries.
 * - `"internal"`: preserves inbound baggage. Only safe when the Worker is not reachable
 *   from the public internet (no `workers.dev` URL, no preview URLs, and no public routes).
 * - Classifier function `(request, env, ctx) => "public" | "internal"`: called once per request
 *   with the full handler arguments so it can inspect a trusted signal such as a shared secret in
 *   `env`.
 */
export type WorkersTrustBoundary<Env = unknown> =
  | "public"
  | "internal"
  | ((request: Request, env: Env, ctx: WaitUntil) => "public" | "internal");

/** Options for instrument. */
export interface InstrumentOptions<Env> {
  /**
   * The telemetry options for the isolate, from the first invocation's env: the service identity,
   * `env` itself for its OTEL_* variables, and the exporter, such as a binding's fetch. Read once,
   * by the invocation that sets telemetry up.
   */
  readonly options?: (env: Env) => WorkersOptions;
  /**
   * Supplies the telemetry instead of setting it up, as a test passes a `@libo11y/test` recorder's.
   * It beats options.
   */
  readonly telemetry?: (env: Env) => Telemetry | Promise<Telemetry>;
  /**
   * instrumentServe's options for fetch, such as route and publicEndpoint, or `false` to skip
   * instrumentServe when a framework (such as Effect HttpRouter) owns its own HTTP server spans.
   */
  readonly serve?: Omit<ServeOptions, "telemetry"> | false;
  /**
   * Trust boundary for incoming HTTP requests handled by `fetch`. Defaults to `"public"`, which
   * strips the inbound W3C baggage entries named by `stripBaggageKeys` before anything reads them
   * (including when `serve: false`). Set to `"internal"` only for Workers with no public URL
   * (`workers_dev = false`, `preview_urls = false`, and no public routes), or pass a per-request
   * classifier `(request, env, ctx) => "public" | "internal"`.
   */
  readonly trustBoundary?: WorkersTrustBoundary<Env>;
  /**
   * The W3C Baggage keys a public trust boundary strips from inbound requests. Defaults to the
   * telemetry's `baggageAttributes`. An empty list strips nothing.
   */
  readonly stripBaggageKeys?: readonly string[];
  /** Options for the flush after each invocation (default deadline 5000 ms). */
  readonly flush?: WorkersFlushOptions;
}

type Fetch<Env> = (request: Request, env: Env, ctx: WaitUntil) => Promise<Response>;

/**
 * Wraps a Worker's handler object: fetch, queue and scheduled run inside spans and flush through
 * waitUntil after every invocation. The result is a new plain object with the handler's own
 * members, so pass an object literal rather than a class instance. Pass the handler you would
 * export:
 *
 * ```ts
 * export default instrument(handler, {
 *   options: (env) => ({ serviceName: "api", environment: env.ENVIRONMENT, env }),
 * });
 * ```
 */
export function instrument<Env, H extends WorkerHandler<Env>>(
  handler: H,
  opts: InstrumentOptions<Env>,
): H & WorkerHandler<Env> {
  let warned = false;
  const served = new WeakMap<Telemetry, { public?: Fetch<Env>; internal?: Fetch<Env> }>();
  const usesInstrumentServe = handler.fetch !== undefined && opts.serve !== false;

  const telemetryFor = async (env: Env): Promise<Telemetry | undefined> => {
    try {
      if (opts.telemetry !== undefined) return await opts.telemetry(env);
      const userOptions = opts.options?.(env) ?? {};
      const resolvedOptions: WorkersOptions =
        usesInstrumentServe && userOptions.metricsFlushIntervalMillis === undefined
          ? { ...userOptions, metricsFlushIntervalMillis: DEFAULT_INSTRUMENT_METRICS_FLUSH_INTERVAL_MILLIS }
          : userOptions;
      return await setup(resolvedOptions);
    } catch (err) {
      if (!warned) {
        warned = true;
        try {
          console.warn(`o11y: telemetry is off: ${err instanceof Error ? err.message : String(err)}`);
        } catch {
          // Nothing is left to report to.
        }
      }
      return undefined;
    }
  };

  const wrapped: WorkerHandler<Env> = { ...handler };

  const fetchHandler = handler.fetch;
  if (fetchHandler !== undefined) {
    const run = (request: Request, env: Env, ctx: WaitUntil): Response | Promise<Response> =>
      fetchHandler.call(handler, request, env, ctx);
    const serveOptions = opts.serve;
    const configuredBoundary: WorkersTrustBoundary<Env> =
      (serveOptions !== false && serveOptions !== undefined ? serveOptions.trustBoundary : undefined) ??
      opts.trustBoundary ??
      "public";
    const stripBaggageKeys =
      (serveOptions !== false && serveOptions !== undefined ? serveOptions.stripBaggageKeys : undefined) ??
      opts.stripBaggageKeys;
    const resolveBoundary = (request: Request, env: Env, ctx: WaitUntil): "public" | "internal" => {
      if (typeof configuredBoundary === "function") {
        try {
          return configuredBoundary(request, env, ctx);
        } catch {
          return "public";
        }
      }
      return configuredBoundary;
    };
    wrapped.fetch = async (request, env, ctx) => {
      const telemetry = await telemetryFor(env);
      if (telemetry === undefined) return run(request, env, ctx);
      const stripKeys = stripBaggageKeys ?? getBaggageAttributes(telemetry);
      const boundary: "public" | "internal" =
        stripKeys.length > 0 ? resolveBoundary(request, env, ctx) : "public";
      const stripPublic = stripKeys.length > 0 && boundary === "public";
      const effectiveReq = stripPublic ? stripBaggageFromRequest(request, stripKeys) : request;
      if (serveOptions === false) {
        try {
          if (stripPublic) {
            const cleanCtx = stripBaggageFromContext(context.active(), stripKeys);
            return await context.with(cleanCtx, () => run(effectiveReq, env, ctx));
          }
          return await run(effectiveReq, env, ctx);
        } finally {
          scheduleFlush(ctx, telemetry, opts.flush);
        }
      }
      let pair = served.get(telemetry);
      if (pair === undefined) {
        pair = {};
        served.set(telemetry, pair);
      }
      let serve = pair[boundary];
      if (serve === undefined) {
        serve = instrumentServe(run, {
          ...serveOptions,
          // Pass the already-classified literal boundary so instrumentServe never re-runs the
          // classifier function a second time.
          trustBoundary: boundary,
          stripBaggageKeys: stripKeys,
          telemetry,
        });
        pair[boundary] = serve;
      }
      try {
        return await serve(effectiveReq, env, ctx);
      } finally {
        scheduleFlush(ctx, telemetry, opts.flush);
      }
    };
  }

  const queueHandler = handler.queue;
  if (queueHandler !== undefined) {
    const queueFlush: WorkersFlushOptions = {
      ...opts.flush,
      forceMetrics: opts.flush?.forceMetrics ?? true,
    };
    wrapped.queue = async (batch, env, ctx) => {
      const telemetry = await telemetryFor(env);
      if (telemetry === undefined) return queueHandler.call(handler, batch, env, ctx);
      try {
        return await traceQueueBatch(batch, () => queueHandler.call(handler, batch, env, ctx), {
          telemetry,
        });
      } finally {
        scheduleFlush(ctx, telemetry, queueFlush);
      }
    };
  }

  const scheduledHandler = handler.scheduled;
  if (scheduledHandler !== undefined) {
    const scheduledFlush: WorkersFlushOptions = {
      ...opts.flush,
      forceMetrics: opts.flush?.forceMetrics ?? true,
    };
    wrapped.scheduled = async (controller, env, ctx) => {
      const telemetry = await telemetryFor(env);
      if (telemetry === undefined) return scheduledHandler.call(handler, controller, env, ctx);
      try {
        return await traceScheduled(controller, () => scheduledHandler.call(handler, controller, env, ctx), {
          telemetry,
        });
      } finally {
        scheduleFlush(ctx, telemetry, scheduledFlush);
      }
    };
  }

  return wrapped as H & WorkerHandler<Env>;
}
