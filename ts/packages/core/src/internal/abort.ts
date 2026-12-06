/**
 * AbortSignal timeout and composition helpers with manual AbortController fallbacks.
 * Uses no DOMException so bare React Native runtimes work without polyfills.
 */
import { clampTimerMillis, MAX_TIMER_MILLIS } from "./otlp-retry.ts";

/** An AbortSignal together with a dispose hook that releases any fallback timers or listeners. */
export interface AbortHandle {
  readonly signal: AbortSignal;
  dispose(): void;
}

const NOOP = (): void => {};

/**
 * Returns an AbortSignal that aborts after ms milliseconds (clamped to a finite non-negative
 * integer within [0, MAX_TIMER_MILLIS] so AbortSignal.timeout never throws on fractional values).
 * Uses AbortSignal.timeout when present, otherwise a manual AbortController with an Error named
 * "TimeoutError" (no DOMException).
 */
export function timeoutSignal(ms: number): AbortHandle {
  const clamped = Math.min(MAX_TIMER_MILLIS, Math.ceil(clampTimerMillis(ms)));
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(clamped), dispose: NOOP };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(Object.assign(new Error("request timed out"), { name: "TimeoutError" }));
  }, clamped);
  (timer as unknown as { unref?: () => void } | undefined)?.unref?.();
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

/**
 * Combines zero or more optional AbortSignals into a single AbortSignal. Uses AbortSignal.any when
 * present, otherwise a manual AbortController whose listeners are removed by dispose().
 */
export function combineAbortSignals(signals: readonly (AbortSignal | undefined)[]): AbortHandle {
  const active: AbortSignal[] = [];
  for (const s of signals) {
    if (s !== undefined) active.push(s);
  }
  if (active.length === 0) {
    return { signal: new AbortController().signal, dispose: NOOP };
  }
  if (active.length === 1) {
    return { signal: active[0] as AbortSignal, dispose: NOOP };
  }
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any(active), dispose: NOOP };
  }
  const controller = new AbortController();
  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason);
      return { signal: controller.signal, dispose: NOOP };
    }
  }
  const listeners: [AbortSignal, () => void][] = [];
  const dispose = (): void => {
    for (const [s, fn] of listeners) s.removeEventListener("abort", fn);
    listeners.length = 0;
  };
  for (const s of active) {
    const onAbort = (): void => {
      dispose();
      controller.abort(s.reason);
    };
    listeners.push([s, onAbort]);
    s.addEventListener("abort", onAbort, { once: true });
  }
  return { signal: controller.signal, dispose };
}
