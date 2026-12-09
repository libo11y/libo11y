/**
 * Maps each Telemetry's ExemplarStore to its raw SDK MeterProvider so platform exporters can
 * record internal self-metrics (such as o11y.export.failures) on ROOT_CONTEXT without going
 * through PolicyMeterProvider or baggage attribute stamping.
 */
import type { MeterProvider } from "@opentelemetry/api";
import type { ExemplarStore } from "../exemplars.ts";

const selfMeters = new WeakMap<ExemplarStore, MeterProvider>();

/** Records the raw SDK MeterProvider for exporters built with store. */
export function registerSelfMeterProvider(store: ExemplarStore, provider: MeterProvider): void {
  selfMeters.set(store, provider);
}

/** Returns the raw SDK MeterProvider associated with store, if any. */
export function selfMeterProviderFor(store: ExemplarStore): MeterProvider | undefined {
  return selfMeters.get(store);
}
