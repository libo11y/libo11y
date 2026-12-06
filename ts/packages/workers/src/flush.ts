/**
 * Flushing after an invocation. A Worker invocation ends when its response is sent, and work it
 * started is cancelled unless the invocation hands it to waitUntil. An ExecutionContext and a
 * DurableObjectState both have waitUntil, so one helper serves Workers and Durable Objects.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { LifecycleOptions, SignalReport, Telemetry } from "@libo11y/core";
import { clampTimerMillis } from "@libo11y/core/internal";

/** What has waitUntil: a Worker's ExecutionContext or a Durable Object's DurableObjectState. */
export interface WaitUntil {
  /** Keeps the invocation alive until promise settles. */
  waitUntil(promise: Promise<unknown>): void;
}

/** Options for {@link scheduleFlush}. */
export interface WorkersFlushOptions extends LifecycleOptions {
  /**
   * When true, bypasses the isolate's metricsFlushIntervalMillis throttle for this flush so
   * changed cumulative metrics (or DELTA snapshots) are collected and exported within this
   * invocation. Queue and scheduled handlers in instrument() enable this automatically so mixed
   * Workers do not lose queue or cron counts to the fetch throttle.
   */
  readonly forceMetrics?: boolean;
}

/** Per-flush context propagated via AsyncLocalStorage to FlushMetricReader and OTLP exporters. */
export interface FlushContext {
  readonly forceMetrics: boolean;
  readonly deadlineAt: number;
}

const DEFAULT_FLUSH_TIMEOUT_MILLIS = 5000;

const flushContextStorage = new AsyncLocalStorage<FlushContext>();

/** Returns the active flush context for the current async execution, if any. */
export function activeFlushContext(): FlushContext | undefined {
  return flushContextStorage.getStore();
}

/** Runs fn inside an explicit FlushContext. */
export function withFlushContext<T>(ctx: FlushContext, fn: () => T): T {
  return flushContextStorage.run(ctx, fn);
}

function resolveFlushTimeout(given: unknown): number {
  const ms = typeof given === "string" && given.trim() !== "" ? Number(given) : given;
  if (typeof ms !== "number" || Number.isNaN(ms)) return DEFAULT_FLUSH_TIMEOUT_MILLIS;
  return clampTimerMillis(ms);
}

/**
 * Flushes telemetry after the invocation, through ctx.waitUntil, so the export outlives the
 * response. Traces and logs export on every flush; metrics export when changed (or when the
 * platform's metricsFlushIntervalMillis has passed, or when options.forceMetrics is true). The
 * flush has core's deadline (options.timeoutMillis, default 5000 ms), which also caps OTLP
 * exporter retries. telemetry may be a promise, such as setup's. Returns the flush, which never
 * rejects, for a caller that wants to wait for it.
 */
export function scheduleFlush(
  ctx: WaitUntil,
  telemetry: Telemetry | Promise<Telemetry>,
  options?: WorkersFlushOptions,
): Promise<SignalReport> {
  const forceMetrics = options?.forceMetrics === true;
  const timeoutMillis = resolveFlushTimeout(options?.timeoutMillis);
  const lifecycleOpts: LifecycleOptions | undefined =
    options?.timeoutMillis === undefined ? undefined : { timeoutMillis: options.timeoutMillis };
  const flushing = Promise.resolve(telemetry).then(
    (t) =>
      flushContextStorage.run({ forceMetrics, deadlineAt: Date.now() + timeoutMillis }, () =>
        t.forceFlush(lifecycleOpts),
      ),
    (error: unknown): SignalReport => ({ ok: false, errors: [{ signal: "lifecycle", error }] }),
  );
  try {
    ctx.waitUntil(flushing);
  } catch {
    // Outside an invocation waitUntil can throw; the flush still runs as far as the runtime lets it.
  }
  return flushing;
}
