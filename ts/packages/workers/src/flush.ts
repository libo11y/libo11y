/**
 * Flushing after an invocation. A Worker invocation ends when its response is sent, and work it
 * started is cancelled unless the invocation hands it to waitUntil. An ExecutionContext and a
 * DurableObjectState both have waitUntil, so one helper serves Workers and Durable Objects.
 */
import type { LifecycleOptions, SignalReport, Telemetry } from "@libo11y/core";

/** What has waitUntil: a Worker's ExecutionContext or a Durable Object's DurableObjectState. */
export interface WaitUntil {
  /** Keeps the invocation alive until promise settles. */
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Flushes telemetry after the invocation, through ctx.waitUntil, so the export outlives the
 * response. Traces and logs export on every flush; metrics only when the platform's
 * metricsFlushIntervalMillis has passed since their last export. The flush has core's deadline
 * (options.timeoutMillis, default 5000 ms). telemetry may be a promise, such as setup's. Returns the
 * flush, which never rejects, for a caller that wants to wait for it.
 */
export function scheduleFlush(
  ctx: WaitUntil,
  telemetry: Telemetry | Promise<Telemetry>,
  options?: LifecycleOptions,
): Promise<SignalReport> {
  const flushing = Promise.resolve(telemetry).then(
    (t) => t.forceFlush(options),
    (error: unknown): SignalReport => ({ ok: false, errors: [{ signal: "lifecycle", error }] }),
  );
  try {
    ctx.waitUntil(flushing);
  } catch {
    // Outside an invocation waitUntil can throw; the flush still runs as far as the runtime lets it.
  }
  return flushing;
}
