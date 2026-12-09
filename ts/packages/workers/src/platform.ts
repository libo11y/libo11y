/**
 * The Workers Platform: OTEL_* from the Worker's env bindings and never from a process environment,
 * the AsyncLocalStorage context, the Workers resource, OTLP/HTTP export over fetch, console lines
 * through console.log and console.warn (Workers Logs), crypto.subtle for SHA-1 and
 * crypto.randomUUID. No runtime metrics: an isolate has no process to measure. Flushes are
 * isolated: a flush waits only for what it exports itself, never for another invocation's exports.
 */
import type { Platform } from "@libo11y/core";
import { setFlushScope, setLogProcessorFactory } from "@libo11y/core/internal";
import { createContextManager } from "./context.ts";
import { otelEnv } from "./env.ts";
import { buildExporters, type WorkersExporterOptions } from "./exporters.ts";
import { activeFlushContext, withFlushContext } from "./flush.ts";
import { IsolatedBatchLogRecordProcessor } from "./log-processor.ts";
import { detectWorkersResource } from "./resource.ts";

/**
 * The default of WorkersPlatformOptions.metricsFlushIntervalMillis for setup() and
 * createTelemetry(): 0 (flush changed metrics within each invocation; unchanged cumulative
 * snapshots are skipped).
 */
export const DEFAULT_METRICS_FLUSH_INTERVAL_MILLIS = 0;

/**
 * The default metricsFlushIntervalMillis applied by instrument() when HTTP RED metrics are
 * enabled (serve !== false): 15 s.
 */
export const DEFAULT_INSTRUMENT_METRICS_FLUSH_INTERVAL_MILLIS = 15000;

/** Options for workersPlatform. */
export interface WorkersPlatformOptions {
  /**
   * The Worker's env bindings. Its string-valued OTEL_* keys are the standard variables; every
   * other key is ignored. Never read in hermetic mode.
   */
  readonly env?: Readonly<Record<string, unknown>>;
  /** Where and how to export. Each field beats its OTEL_EXPORTER_OTLP_* variable. */
  readonly exporter?: WorkersExporterOptions;
  /**
   * Additional OTLP exporters for dual-export rollouts. Each exporter receives spans, logs, and
   * metrics independently with its own endpoint/fetch binding, headers, compression, timeout,
   * protocol, and metric temporality preference (without inheriting primary OTEL_EXPORTER_OTLP_*
   * env variables). Failure of one exporter never blocks or drops another.
   */
  readonly additionalExporters?: readonly WorkersExporterOptions[];
  /**
   * The least time between two metric exports of one isolate, in milliseconds. Traces and logs
   * export on every flush; metrics export when changed (or on any DELTA data point) once this
   * interval has passed since the last export. Default 0 for setup() (flush-on-change);
   * instrument() defaults to 15000 when wrapping fetch with instrumentServe (while queue and
   * scheduled flushes force changed metrics via forceMetrics: true).
   */
  readonly metricsFlushIntervalMillis?: number;
}

/** A new Workers Platform for createTelemetryWith and setupWith. */
export function workersPlatform(opts: WorkersPlatformOptions = {}): Platform {
  const env = otelEnv(opts.env);
  const interval = opts.metricsFlushIntervalMillis;
  const metricsFlushIntervalMillis =
    typeof interval === "number" && Number.isFinite(interval) && interval >= 0
      ? interval
      : DEFAULT_METRICS_FLUSH_INTERVAL_MILLIS;
  // Bound now, before captureConsole patches the console, so a sink line never re-enters capture.
  const log = console.log.bind(console);
  const warn = console.warn.bind(console);
  const platform: Platform = {
    name: "workers",
    env: () => env,
    detectResource: (hermetic) => detectWorkersResource(hermetic, env),
    contextManager: createContextManager,
    buildExporters: (req) =>
      buildExporters(req, {
        env,
        exporter: opts.exporter,
        additionalExporters: opts.additionalExporters,
        metricsFlushIntervalMillis,
      }),
    writeConsoleLine: (line) => log(line),
    writeDiagnosticLine: (line) => warn(line),
    sha1: async (data) =>
      new Uint8Array(await crypto.subtle.digest("SHA-1", data as Uint8Array<ArrayBuffer>)),
    randomUUID: () => crypto.randomUUID(),
    console: globalThis.console,
    // Each flush belongs to one invocation: workerd ties a promise to the invocation that made it.
    isolatedFlushes: true,
  };
  setLogProcessorFactory(
    platform,
    (exporter, batch) => new IsolatedBatchLogRecordProcessor({ exporter, ...batch }),
  );
  setFlushScope(platform, (timeoutMillis, fn) => {
    const existing = activeFlushContext();
    const candidateDeadline = Date.now() + timeoutMillis;
    const deadlineAt =
      existing !== undefined ? Math.min(existing.deadlineAt, candidateDeadline) : candidateDeadline;
    return withFlushContext({ forceMetrics: existing?.forceMetrics ?? false, deadlineAt }, fn);
  });
  return platform;
}
