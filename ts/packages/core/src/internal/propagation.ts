/**
 * Shared propagation gate metadata hook attached to Telemetry handles via a registered Symbol.
 *
 * Runtime packages (@libo11y/web, @libo11y/react-native, @libo11y/rum, @libo11y/server) attach
 * their runtime tag, recording gate, destination allowlist, ignore matcher, and optional untraced
 * fetch so adapters such as @libo11y/effect enforce one gated carrier per hop without coupling to
 * concrete runtime packages.
 */
import type { Telemetry } from "../telemetry.ts";

/** Runtime category used by adapters to choose redirect and transport behavior explicitly. */
export type PropagationRuntime = "browser" | "react-native" | "server";

/** Registered symbol under which a Telemetry handle carries its PropagationConfig. */
export const PROPAGATION_SYMBOL: unique symbol = Symbol.for("libo11y.propagation") as never;

/** Propagation gate and destination configuration attached to a Telemetry handle. */
export interface PropagationConfig {
  readonly runtime: PropagationRuntime;
  /** True when telemetry is enabled, consent is granted, and no kill switch is active. */
  isRecording(): boolean;
  /** True when outbound propagation headers/envelopes are allowed for url. */
  shouldPropagate(url: string): boolean;
  /** True when url must not be traced or receive propagation headers. */
  isIgnored(url: string): boolean;
  /** Optional untraced/pristine fetch implementation that bypasses global instrumentation patches. */
  readonly fetch?: typeof fetch | undefined;
}

function isPropagationConfig(value: unknown): value is PropagationConfig {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    (v.runtime === "browser" || v.runtime === "react-native" || v.runtime === "server") &&
    typeof v.isRecording === "function" &&
    typeof v.shouldPropagate === "function" &&
    typeof v.isIgnored === "function" &&
    (v.fetch === undefined || typeof v.fetch === "function")
  );
}

/** Reads the PropagationConfig attached to telemetry, or undefined if none is attached. Never throws. */
export function getPropagationConfig(telemetry: Telemetry | undefined): PropagationConfig | undefined {
  if (telemetry === undefined || telemetry === null) return undefined;
  try {
    const raw: unknown = (telemetry as { [PROPAGATION_SYMBOL]?: unknown })[PROPAGATION_SYMBOL];
    return isPropagationConfig(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Attaches (or replaces) the non-enumerable PropagationConfig on telemetry. */
export function setPropagationConfig(telemetry: Telemetry, config: PropagationConfig): void {
  Object.defineProperty(telemetry, PROPAGATION_SYMBOL, {
    value: config,
    configurable: true,
    enumerable: false,
    writable: true,
  });
}
