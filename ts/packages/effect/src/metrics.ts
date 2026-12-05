/**
 * Effect metrics on a libo11y telemetry's meter provider. The layer provides Effect's
 * MetricRegistry with a registry that bridges each series as Effect registers it:
 *
 * - Counter: each update adds to an OpenTelemetry counter, or an up-down counter when the Effect
 *   counter is not incremental.
 * - Frequency: each occurrence adds 1 to a counter, with the word under the attribute "key", as
 *   @effect/opentelemetry reports it.
 * - Histogram: each value is recorded in a histogram with the Effect histogram's boundaries.
 * - Summary: each value is recorded in a histogram with the default boundaries; OpenTelemetry has
 *   no summary.
 * - Gauge: an observable gauge reads the Effect gauge's value at each collection.
 *
 * The measurements are taken on telemetry.meterProvider, the policy-wrapping one, so their
 * attributes pass the sensitivity policy, and a measurement inside a sampled Effect span carries
 * an exemplar of it. An Effect metric's own attributes, and those Metric.withAttributes adds, are
 * the measurement's attributes. A series registered with Metric.registerUnsafe reports through its
 * get hook only, so only gauges registered that way are bridged.
 */
import type { Telemetry } from "@libo11y/core";
import type { Attributes, Counter, Histogram, Meter, UpDownCounter } from "@opentelemetry/api";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import { VERSION } from "./version.ts";

/** The instrumentation scope of the bridged metrics. */
const SCOPE = "@libo11y/effect";

type Metadata = Metric.Metric.Metadata<unknown, unknown>;
type Hooks = Metric.Metric.Hooks<unknown, unknown>;

const EMPTY: Context.Context<never> = Context.empty();

function attributesOf(metadata: Metadata): Attributes {
  return { ...(metadata.attributes ?? {}) };
}

function numberOf(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : (value as number);
}

/**
 * A MetricRegistry that bridges each series to OpenTelemetry instruments as Effect registers it.
 * It is a Map, as Effect's registry is, so Metric.snapshot and anything else that reads the
 * registry keeps working.
 */
class BridgeRegistry extends Map<string, Metadata> {
  private meterInstance: Meter | undefined;
  private provider: Telemetry["meterProvider"] | undefined;
  private readonly instruments = new Map<string, Counter | UpDownCounter | Histogram>();
  private readonly gauges = new Set<string>();

  bind(provider: Telemetry["meterProvider"]): this {
    this.provider = provider;
    return this;
  }

  private meter(): Meter | undefined {
    if (this.meterInstance === undefined && this.provider !== undefined) {
      this.meterInstance = this.provider.getMeter(SCOPE, VERSION);
    }
    return this.meterInstance;
  }

  override set(key: string, metadata: Metadata): this {
    try {
      this.bridge(metadata);
    } catch {
      // The metric still works in Effect; only its export is lost.
    }
    return super.set(key, metadata);
  }

  private instrument<I extends Counter | UpDownCounter | Histogram>(key: string, make: () => I): I {
    let instrument = this.instruments.get(key) as I | undefined;
    if (instrument === undefined) {
      instrument = make();
      this.instruments.set(key, instrument);
    }
    return instrument;
  }

  // Effect reads metadata.hooks right after it stores the metadata, so wrapping them in place is
  // what makes the first update reach the instrument too.
  private wrap(metadata: Metadata, record: (input: unknown) => void): void {
    const hooks = metadata.hooks;
    const update = hooks.update;
    const modify = hooks.modify;
    const wrapped: Hooks = {
      get: hooks.get,
      update: (input, ctx) => {
        update(input, ctx);
        try {
          record(input);
        } catch {
          // As in set.
        }
      },
      modify:
        modify === update
          ? (input, ctx) => {
              modify(input, ctx);
              try {
                record(input);
              } catch {
                // As in set.
              }
            }
          : modify,
    };
    (metadata as { hooks: Hooks }).hooks = wrapped;
  }

  private bridge(metadata: Metadata): void {
    const meter = this.meter();
    if (meter === undefined) return;
    const { id, description } = metadata;
    const options = description === undefined ? {} : { description };
    const attrs = attributesOf(metadata);
    switch (metadata.type) {
      case "Counter": {
        const state = metadata.hooks.get(EMPTY) as { readonly incremental?: boolean };
        if (state.incremental === true) {
          const counter = this.instrument(`counter:${id}`, () => meter.createCounter(id, options));
          this.wrap(metadata, (input) => {
            const n = numberOf(input);
            if (n >= 0) counter.add(n, attrs);
          });
        } else {
          const counter = this.instrument(`updown:${id}`, () => meter.createUpDownCounter(id, options));
          this.wrap(metadata, (input) => counter.add(numberOf(input), attrs));
        }
        return;
      }
      case "Frequency": {
        const counter = this.instrument(`counter:${id}`, () => meter.createCounter(id, options));
        this.wrap(metadata, (input) => counter.add(1, { ...attrs, key: String(input) }));
        return;
      }
      case "Histogram": {
        const state = metadata.hooks.get(EMPTY) as {
          readonly buckets?: readonly (readonly [number, number])[];
        };
        const boundaries = (state.buckets ?? []).map(([boundary]) => boundary);
        const histogram = this.instrument(`histogram:${id}`, () =>
          meter.createHistogram(id, {
            ...options,
            ...(boundaries.length === 0 ? {} : { advice: { explicitBucketBoundaries: boundaries } }),
          }),
        );
        this.wrap(metadata, (input) => histogram.record(numberOf(input), attrs));
        return;
      }
      case "Summary": {
        const histogram = this.instrument(`histogram:${id}`, () => meter.createHistogram(id, options));
        this.wrap(metadata, (input) =>
          histogram.record(numberOf((input as readonly [number, number])[0]), attrs),
        );
        return;
      }
      case "Gauge": {
        if (this.gauges.has(id)) return;
        this.gauges.add(id);
        meter.createObservableGauge(id, options).addCallback((result) => {
          for (const series of this.values()) {
            if (series.id !== id || series.type !== "Gauge") continue;
            try {
              const state = series.hooks.get(EMPTY) as { readonly value: unknown };
              result.observe(numberOf(state.value), attributesOf(series));
            } catch {
              // A gauge that cannot be read is left out of this collection.
            }
          }
        });
        return;
      }
    }
  }
}

// One registry per meter provider, as Effect's default registry is one per program: a layer that is
// built again, as one provided per invocation is, keeps the series and their gauges, and registers
// no second gauge callback.
const registries = new WeakMap<object, BridgeRegistry>();

function registryFor(provider: Telemetry["meterProvider"]): BridgeRegistry {
  let registry = registries.get(provider);
  if (registry === undefined) {
    registry = new BridgeRegistry().bind(provider);
    registries.set(provider, registry);
  }
  return registry;
}

/**
 * A layer that bridges Effect metrics to telemetry.meterProvider. Every layer for one telemetry
 * shares one registry, so building the layer again keeps the series it has.
 */
export function metricsLayer(telemetry: Telemetry): Layer.Layer<never> {
  return Layer.sync(Metric.MetricRegistry, () => registryFor(telemetry.meterProvider));
}
