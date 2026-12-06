/**
 * Shared log processor factory hook attached to a Platform via a registered Symbol.
 *
 * Runtimes with invocation-isolated I/O (such as @libo11y/workers under workerd) attach a
 * LogProcessorFactory so createTelemetryWith builds their invocation-isolated batching log
 * record processor instead of wrapping upstream BatchLogRecordProcessor in
 * CoalescingLogRecordProcessor (which shares follow-up promises across invocations).
 */
import type { LogRecordExporter, LogRecordProcessor } from "@opentelemetry/sdk-logs";
import type { BatchOptions } from "../config.ts";
import type { Platform } from "../platform.ts";

/** Registered symbol under which a Platform may carry a custom LogProcessorFactory. */
export const LOG_PROCESSOR_SYMBOL: unique symbol = Symbol.for("libo11y.logProcessor") as never;

/** Builds a custom LogRecordProcessor around core's watched log exporter and batch options. */
export type LogProcessorFactory = (exporter: LogRecordExporter, batch: BatchOptions) => LogRecordProcessor;

/** Reads the LogProcessorFactory attached to platform, or undefined if none is attached. */
export function getLogProcessorFactory(platform: Platform): LogProcessorFactory | undefined {
  const fn = (platform as { readonly [LOG_PROCESSOR_SYMBOL]?: unknown })[LOG_PROCESSOR_SYMBOL];
  return typeof fn === "function" ? (fn as LogProcessorFactory) : undefined;
}

/** Attaches a non-enumerable LogProcessorFactory onto platform. */
export function setLogProcessorFactory(platform: Platform, factory: LogProcessorFactory): void {
  Object.defineProperty(platform, LOG_PROCESSOR_SYMBOL, {
    value: factory,
    configurable: true,
    enumerable: false,
    writable: true,
  });
}
