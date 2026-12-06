/**
 * Internal symbol hook reporting whether a Telemetry handle was built with OTEL_SDK_DISABLED=true.
 * Uses a registered Symbol so detached.ts avoids duck-typing TelemetryHandle internals and avoids
 * importing telemetry.ts (and its SDK provider closure).
 */
import type { Telemetry } from "../telemetry.ts";

/** Registered symbol storing the sdkDisabled boolean on TelemetryHandle instances. */
export const DISABLED_SYMBOL: unique symbol = Symbol.for("libo11y.disabled") as never;

/** Reports whether handle was built with OTEL_SDK_DISABLED=true. */
export function isTelemetryDisabled(telemetry: Telemetry): boolean {
  return (telemetry as { readonly [DISABLED_SYMBOL]?: unknown })[DISABLED_SYMBOL] === true;
}
