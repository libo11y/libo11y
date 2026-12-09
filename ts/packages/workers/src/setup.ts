/**
 * setup and createTelemetry bound to the Workers platform.
 *
 * A Worker isolate serves many invocations, and its global scope may not start timers or I/O, so
 * telemetry is set up inside the first invocation and kept for the isolate's life. setup is
 * memoized per isolate: every call made while a telemetry from it is live, or while one is being
 * built, returns the same promise, so concurrent first requests build one telemetry. A call after
 * that telemetry shut down, or after a setup that failed, builds a new one. Core's process-wide
 * guard still applies: while a telemetry from another setup is live, setup fails with ALREADY_SETUP.
 */
import { createTelemetryWith, setupWith, type Telemetry, type TelemetryOptions } from "@libo11y/core";
import { type WorkersPlatformOptions, workersPlatform } from "./platform.ts";

/** The libo11y telemetry options, and the Workers platform's. */
export interface WorkersOptions extends TelemetryOptions, WorkersPlatformOptions {}

// The guard core's setupWith holds while a global telemetry is live, shared by every copy of core.
const GUARD: unique symbol = Symbol.for("libo11y.setup") as never;

function guardHeld(): boolean {
  return (globalThis as unknown as Record<symbol, unknown>)[GUARD] === true;
}

interface Memo {
  promise: Promise<Telemetry>;
  telemetry: Telemetry | undefined;
}

let memo: Memo | undefined;

function split(options: WorkersOptions): { core: TelemetryOptions; platform: WorkersPlatformOptions } {
  const { env, exporter, additionalExporters, metricsFlushIntervalMillis, ...core } = options;
  return {
    core,
    platform: {
      ...(env === undefined ? {} : { env }),
      ...(exporter === undefined ? {} : { exporter }),
      ...(additionalExporters === undefined ? {} : { additionalExporters }),
      ...(metricsFlushIntervalMillis === undefined ? {} : { metricsFlushIntervalMillis }),
    },
  };
}

/**
 * Builds telemetry on the Workers platform once per isolate, emits the o11y.telemetry.configured
 * canary and installs it globally: the AsyncLocalStorage context manager, the tracer, meter and
 * logger providers, the propagator and the error handler. Call it inside a handler, never at module
 * scope, which workerd does not let start timers. Every later call returns the first call's
 * promise while its telemetry is live, whatever options it passes. It rejects with O11yError as
 * core's setupWith does, and the next call tries again.
 */
export function setup(options: WorkersOptions = {}): Promise<Telemetry> {
  const current = memo;
  if (current !== undefined) {
    // A settled telemetry is handed out in a promise of this invocation's own. workerd ties a
    // promise to the invocation that made it, and awaiting one from an invocation that has ended
    // queues work into a context that no longer runs.
    if (current.telemetry !== undefined && guardHeld()) return Promise.resolve(current.telemetry);
    if (current.telemetry === undefined) return current.promise;
  }
  const { core, platform } = split(options);
  const entry: Memo = { promise: Promise.resolve(undefined as never), telemetry: undefined };
  entry.promise = setupWith(core, workersPlatform(platform)).then(
    (telemetry) => {
      entry.telemetry = telemetry;
      return telemetry;
    },
    (err: unknown) => {
      if (memo === entry) memo = undefined;
      throw err;
    },
  );
  memo = entry;
  return entry.promise;
}

/**
 * Builds telemetry on the Workers platform without touching any global, without the canary and
 * without memoizing it, as a test or a second pipeline wants.
 */
export function createTelemetry(options: WorkersOptions = {}): Promise<Telemetry> {
  const { core, platform } = split(options);
  return createTelemetryWith(core, workersPlatform(platform));
}
