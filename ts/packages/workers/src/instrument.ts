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
import { instrumentServe, type ServeOptions } from "@libo11y/core/edge";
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
  const served = new WeakMap<Telemetry, Fetch<Env>>();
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
    wrapped.fetch = async (request, env, ctx) => {
      const telemetry = await telemetryFor(env);
      if (telemetry === undefined) return run(request, env, ctx);
      if (serveOptions === false) {
        try {
          return await run(request, env, ctx);
        } finally {
          scheduleFlush(ctx, telemetry, opts.flush);
        }
      }
      let serve = served.get(telemetry);
      if (serve === undefined) {
        serve = instrumentServe(run, { ...serveOptions, telemetry });
        served.set(telemetry, serve);
      }
      try {
        return await serve(request, env, ctx);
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
