/**
 * instrument: a thin wrapper for a plain Worker's handler object. Each invocation sets telemetry up
 * (once per isolate), runs the handler inside a span, and flushes through waitUntil.
 *
 * - fetch runs through instrumentServe from @libo11y/server/edge: a SERVER span named
 *   "<METHOD> <route>" that continues an inbound W3C traceparent, the stable HTTP semantic
 *   conventions, and http.server.request.duration with exemplars.
 * - queue gets a CONSUMER span "process <queue>" with the messaging attributes.
 * - scheduled gets a SERVER span "scheduled <cron>" with the FaaS timer attributes.
 *
 * Any other member of the handler (email, tail, a Durable Object class export) passes through
 * unchanged. An application that builds its own server spans, as Effect's HttpServer does, calls
 * setup and scheduleFlush itself instead.
 *
 * The telemetry never fails an invocation: when setup fails, the handler runs without telemetry
 * and the failure is written once per isolate to console.warn.
 */
import type { LifecycleOptions, Telemetry } from "@libo11y/core";
import { instrumentServe, type ServeOptions } from "@libo11y/server/edge";
import { type Attributes, type Span, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { scheduleFlush, type WaitUntil } from "./flush.ts";
import { setup, type WorkersOptions } from "./setup.ts";
import { VERSION } from "./version.ts";

/** The instrumentation scope of the queue and scheduled spans. */
const SCOPE = "@libo11y/workers";

/** The fields of a queue MessageBatch the span reads. */
export interface WorkerMessageBatch {
  /** The queue's name: messaging.destination.name. */
  readonly queue: string;
  /** The messages: their count is messaging.batch.message_count. */
  readonly messages: readonly unknown[];
}

/** The fields of a ScheduledController the span reads. */
export interface WorkerScheduledController {
  /** The cron pattern that fired: faas.cron. */
  readonly cron: string;
  /** When the invocation was scheduled, in milliseconds since the epoch: faas.time. */
  readonly scheduledTime: number;
}

/**
 * The handlers instrument wraps, as a Worker's default export declares them. Every member is
 * optional; members it does not know pass through.
 */
export interface WorkerHandler<Env> {
  /** An HTTP request: a SERVER span through instrumentServe. */
  fetch?(request: Request, env: Env, ctx: WaitUntil): Response | Promise<Response>;
  /** A queue batch: a CONSUMER span "process <queue>". */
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
  /** instrumentServe's options for fetch, such as route and publicEndpoint. */
  readonly serve?: Omit<ServeOptions, "telemetry">;
  /** The deadline of the flush after each invocation. Default core's, 5000 ms. */
  readonly flush?: LifecycleOptions;
}

type Fetch<Env> = (request: Request, env: Env, ctx: WaitUntil) => Promise<Response>;

function errorType(err: unknown): string {
  if (err instanceof Error && err.name !== "") return err.name;
  return "_OTHER";
}

function fail(span: Span, err: unknown): void {
  try {
    if (err instanceof Error) span.recordException(err);
    else span.recordException(String(err));
    span.setAttribute("error.type", errorType(err));
    span.setStatus({ code: SpanStatusCode.ERROR });
  } catch {
    // A span that cannot record changes nothing the caller sees.
  }
}

/**
 * Runs fn inside a span of telemetry's tracer and ends it, recording a throw and rethrowing it.
 * A span that cannot start leaves fn uninstrumented.
 */
async function inSpan<T>(
  telemetry: Telemetry,
  name: string,
  kind: SpanKind,
  attributes: Attributes,
  fn: () => T | Promise<T>,
): Promise<T> {
  let started: ((run: (span: Span) => Promise<T>) => Promise<T>) | undefined;
  try {
    const tracer = telemetry.tracerProvider.getTracer(SCOPE, VERSION);
    started = (run) => tracer.startActiveSpan(name, { kind, attributes }, run);
  } catch {
    started = undefined;
  }
  if (started === undefined) return fn();
  return started(async (span) => {
    try {
      return await fn();
    } catch (err) {
      fail(span, err);
      throw err;
    } finally {
      try {
        span.end();
      } catch {
        // As above.
      }
    }
  });
}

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

  const telemetryFor = async (env: Env): Promise<Telemetry | undefined> => {
    try {
      if (opts.telemetry !== undefined) return await opts.telemetry(env);
      return await setup(opts.options?.(env) ?? {});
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
    wrapped.fetch = async (request, env, ctx) => {
      const telemetry = await telemetryFor(env);
      if (telemetry === undefined) return run(request, env, ctx);
      let serve = served.get(telemetry);
      if (serve === undefined) {
        serve = instrumentServe(run, { ...opts.serve, telemetry });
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
    wrapped.queue = async (batch, env, ctx) => {
      const telemetry = await telemetryFor(env);
      if (telemetry === undefined) return queueHandler.call(handler, batch, env, ctx);
      const attributes: Attributes = {
        "messaging.system": "cloudflare_queues",
        "messaging.operation.type": "process",
        "messaging.operation.name": "process",
        "messaging.destination.name": batch.queue,
        "messaging.batch.message_count": batch.messages.length,
        "faas.trigger": "pubsub",
      };
      try {
        return await inSpan(telemetry, `process ${batch.queue}`, SpanKind.CONSUMER, attributes, () =>
          queueHandler.call(handler, batch, env, ctx),
        );
      } finally {
        scheduleFlush(ctx, telemetry, opts.flush);
      }
    };
  }

  const scheduledHandler = handler.scheduled;
  if (scheduledHandler !== undefined) {
    wrapped.scheduled = async (controller, env, ctx) => {
      const telemetry = await telemetryFor(env);
      if (telemetry === undefined) return scheduledHandler.call(handler, controller, env, ctx);
      const attributes: Attributes = { "faas.trigger": "timer", "faas.cron": controller.cron };
      try {
        attributes["faas.time"] = new Date(controller.scheduledTime).toISOString();
      } catch {
        // An invalid time leaves the attribute out.
      }
      try {
        return await inSpan(telemetry, `scheduled ${controller.cron}`, SpanKind.SERVER, attributes, () =>
          scheduledHandler.call(handler, controller, env, ctx),
        );
      } finally {
        scheduleFlush(ctx, telemetry, opts.flush);
      }
    };
  }

  return wrapped as H & WorkerHandler<Env>;
}
