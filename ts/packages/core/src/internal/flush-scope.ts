/**
 * Optional flush-scope hook attached to a Platform via a registered Symbol.
 *
 * Platforms whose exporters read an active flush deadline from AsyncLocalStorage (such as
 * @libo11y/workers) attach a FlushScopeRunner so direct `telemetry.forceFlush({ timeoutMillis })`
 * calls also bound exporter attempts and retries to the flush deadline.
 */
import type { Platform } from "../platform.ts";

/** Registered symbol under which a Platform may carry a FlushScopeRunner. */
export const FLUSH_SCOPE_SYMBOL: unique symbol = Symbol.for("libo11y.flushScope") as never;

/** Wraps a flush invocation with the active flush deadline in milliseconds. */
export type FlushScopeRunner = <T>(timeoutMillis: number, fn: () => Promise<T>) => Promise<T>;

/** Reads the FlushScopeRunner attached to platform, or undefined if none is attached. */
export function getFlushScope(platform: Platform): FlushScopeRunner | undefined {
  const fn = (platform as { readonly [FLUSH_SCOPE_SYMBOL]?: unknown })[FLUSH_SCOPE_SYMBOL];
  return typeof fn === "function" ? (fn as FlushScopeRunner) : undefined;
}

/** Attaches a non-enumerable FlushScopeRunner onto platform. */
export function setFlushScope(platform: Platform, runner: FlushScopeRunner): void {
  Object.defineProperty(platform, FLUSH_SCOPE_SYMBOL, {
    value: runner,
    configurable: true,
    enumerable: false,
    writable: true,
  });
}
