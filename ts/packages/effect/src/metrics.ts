/**
 * Effect metrics on a libo11y telemetry's meter provider. All access to Effect's MetricRegistry
 * internals (metadata.hooks wrapping and Metric.registerUnsafe pull-only detection) is isolated in
 * this module; see metrics-internals.test.ts for the runtime upgrade canary.
 *
 * Push series (updated via Metric.update / Metric.modify):
 * - Counter: adds to an OpenTelemetry Counter (incremental) or UpDownCounter (non-incremental).
 * - Frequency: adds 1 to an OpenTelemetry Counter with attribute "key" set to the word.
 * - Histogram: records in an OpenTelemetry Histogram with the Effect histogram's boundaries.
 * - Summary: records in an OpenTelemetry Histogram with default boundaries (OTel has no Summary).
 * - Gauge: observed at each collection via an OpenTelemetry ObservableGauge.
 *
 * Pull-only series (registered via Metric.registerUnsafe, where Effect installs constVoid hooks):
 * - Counter (incremental): bridged via ObservableCounter.
 * - Counter (non-incremental): bridged via ObservableUpDownCounter.
 * - Frequency: bridged via ObservableCounter emitting per-key counts under attribute "key".
 * - Gauge: bridged via ObservableGauge.
 * - Histogram / Summary: OpenTelemetry JS has no observable histogram or summary instrument, so
 *   pull-only Histogram and Summary registrations are not bridged.
 *
 * All observable instruments share a single Meter.addBatchObservableCallback so Metric.snapshotUnsafe
 * runs at most once per collection cycle (O(N) rather than O(N^2)), and callbacks are detached via
 * Meter.removeBatchObservableCallback whenever a dynamic TelemetryRef clears or switches providers.
 *
 * Measurements run on telemetry.meterProvider (the policy-wrapping provider), so attributes pass
 * the sensitivity policy and measurements inside sampled Effect spans carry exemplars.
 */
import type { Telemetry } from "@libo11y/core";
import type {
  Attributes,
  BatchObservableCallback,
  BatchObservableResult,
  Counter,
  Gauge,
  Histogram,
  Meter,
  Observable,
  UpDownCounter,
} from "@opentelemetry/api";
import * as Context from "effect/Context";
import { constVoid } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import { VERSION } from "./version.ts";

/** The instrumentation scope of the bridged metrics. */
const SCOPE = "@libo11y/effect";

type Metadata = Metric.Metric.Metadata<unknown, unknown>;
type Hooks = Metric.Metric.Hooks<unknown, unknown>;
type PullKind = "gauge" | "counter-inc" | "counter-updown" | "frequency";

function attributesOf(attributes: Readonly<Record<string, string>> | undefined): Attributes {
  return { ...(attributes ?? {}) };
}

function numberOf(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : (value as number);
}

/**
 * Effect 4.2's Metric.registerUnsafe stores `{ get: hooks.get, update: constVoid, modify: constVoid }`
 * in MetricRegistry. Identifying that exact pair distinguishes pull-only registrations from
 * standard push metrics without depending on private fields.
 */
function isPullOnlyHooks(hooks: Hooks): boolean {
  return hooks.update === constVoid && hooks.modify === constVoid;
}

/**
 * A MetricRegistry that bridges each series to OpenTelemetry instruments as Effect registers it.
 * It is a Map, as Effect's registry is, so Metric.snapshot and Metric.snapshotUnsafe keep working.
 */
class BridgeRegistry extends Map<string, Metadata> {
  private meterInstance: Meter | undefined;
  private provider: Telemetry["meterProvider"] | undefined;
  private readonly instruments = new Map<string, Counter | UpDownCounter | Histogram | Gauge>();
  private readonly observableHandles = new Map<string, Observable>();
  private readonly pullOnlyKeys = new Set<string>();
  private readonly wrappedMetadata = new WeakSet<Metadata>();
  private readonly snapshotContext: Context.Context<never>;
  private activeBatchMeter: Meter | undefined;
  private activeBatchCallback: BatchObservableCallback | undefined;
  private activeBatchObservables: Observable[] = [];

  constructor() {
    super();
    this.snapshotContext = Context.make(Metric.MetricRegistry, this);
  }

  private detachBatchCallback(): void {
    if (
      this.activeBatchMeter !== undefined &&
      this.activeBatchCallback !== undefined &&
      this.activeBatchObservables.length > 0
    ) {
      try {
        this.activeBatchMeter.removeBatchObservableCallback(
          this.activeBatchCallback,
          this.activeBatchObservables,
        );
      } catch {
        // Detaching from a shut-down meter must never throw.
      }
    }
    this.activeBatchMeter = undefined;
    this.activeBatchCallback = undefined;
    this.activeBatchObservables = [];
  }

  private syncBatchCallback(meter: Meter): void {
    this.detachBatchCallback();
    if (this.observableHandles.size === 0) return;
    const observables = [...this.observableHandles.values()];
    const callback: BatchObservableCallback = (batchResult) => {
      this.collectAllObservables(batchResult);
    };
    meter.addBatchObservableCallback(callback, observables);
    this.activeBatchMeter = meter;
    this.activeBatchCallback = callback;
    this.activeBatchObservables = observables;
  }

  bind(provider: Telemetry["meterProvider"] | undefined): this {
    if (this.provider === provider) return this;
    this.detachBatchCallback();
    this.provider = provider;
    this.meterInstance = undefined;
    this.instruments.clear();
    this.observableHandles.clear();
    const meter = this.meter();
    if (meter !== undefined) {
      for (const [key, metadata] of this.entries()) {
        try {
          this.bridgeObservable(key, metadata, false);
        } catch {
          // A metric that cannot be bridged still works in Effect.
        }
      }
      this.syncBatchCallback(meter);
    }
    return this;
  }

  private meter(): Meter | undefined {
    if (this.meterInstance === undefined && this.provider !== undefined) {
      this.meterInstance = this.provider.getMeter(SCOPE, VERSION);
    }
    return this.meterInstance;
  }

  override set(key: string, metadata: Metadata): this {
    const pullOnly = isPullOnlyHooks(metadata.hooks);
    if (pullOnly) {
      this.pullOnlyKeys.add(key);
    } else {
      this.pullOnlyKeys.delete(key);
    }
    super.set(key, metadata);
    try {
      this.bridge(key, metadata, pullOnly);
    } catch {
      // The metric still works in Effect; only its export is lost.
    }
    return this;
  }

  override delete(key: string): boolean {
    this.pullOnlyKeys.delete(key);
    return super.delete(key);
  }

  override clear(): void {
    this.pullOnlyKeys.clear();
    super.clear();
  }

  private instrument<I extends Counter | UpDownCounter | Histogram | Gauge>(key: string, make: () => I): I {
    let instrument = this.instruments.get(key) as I | undefined;
    if (instrument === undefined) {
      instrument = make();
      this.instruments.set(key, instrument);
    }
    return instrument;
  }

  // Effect reads metadata.hooks right after it stores the metadata, so wrapping them in place is
  // what makes the first update reach the instrument too. Resolving the meter lazily inside record
  // lets metrics registered before a dynamic TelemetryRef attaches begin exporting once attached.
  private wrap(
    metadata: Metadata,
    record: (meter: Meter, input: unknown) => void,
    wrapModifyAlways = false,
  ): void {
    if (this.wrappedMetadata.has(metadata)) return;
    this.wrappedMetadata.add(metadata);
    const hooks = metadata.hooks;
    const update = hooks.update;
    const modify = hooks.modify;
    const dispatch = (input: unknown): void => {
      const meter = this.meter();
      if (meter === undefined) return;
      try {
        record(meter, input);
      } catch {
        // As in set.
      }
    };
    const wrapped: Hooks = {
      get: hooks.get,
      update: (input, ctx) => {
        update(input, ctx);
        dispatch(input);
      },
      modify:
        modify === update || wrapModifyAlways
          ? (input, ctx) => {
              modify(input, ctx);
              dispatch(input);
            }
          : modify,
    };
    (metadata as { hooks: Hooks }).hooks = wrapped;
  }

  private observeEntry(
    batchResult: BatchObservableResult,
    type: Metric.Metric.Type,
    id: string,
    attributes: Attributes,
    state: unknown,
  ): void {
    switch (type) {
      case "Gauge": {
        const handle = this.observableHandles.get(`gauge:${id}`);
        const value = (state as { readonly value?: unknown } | undefined)?.value;
        if (handle !== undefined && value !== undefined) {
          batchResult.observe(handle, numberOf(value), attributes);
        }
        return;
      }
      case "Counter": {
        const counterState = state as
          | { readonly count?: unknown; readonly incremental?: boolean }
          | undefined;
        if (counterState === undefined || counterState.count === undefined) return;
        const kind: PullKind = counterState.incremental === true ? "counter-inc" : "counter-updown";
        const handle = this.observableHandles.get(`${kind}:${id}`);
        if (handle !== undefined) {
          batchResult.observe(handle, numberOf(counterState.count), attributes);
        }
        return;
      }
      case "Frequency": {
        const handle = this.observableHandles.get(`frequency:${id}`);
        const occurrences = (state as { readonly occurrences?: ReadonlyMap<string, number> } | undefined)
          ?.occurrences;
        if (handle === undefined || !(occurrences instanceof Map)) return;
        for (const [word, count] of occurrences) {
          batchResult.observe(handle, count, { ...attributes, key: word });
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * Collects all bridged observable instruments in a single O(N) pass using Effect's documented
   * Metric.snapshotUnsafe(context) when no push+pull id conflict exists and all getters succeed,
   * falling back to a single per-entry isolated pass if any getter throws or mixes push and pull.
   */
  private collectAllObservables(batchResult: BatchObservableResult): void {
    let hasMixedPushAndPull = false;
    for (const [key, series] of this.entries()) {
      if (!this.pullOnlyKeys.has(key)) continue;
      if (series.type === "Counter") {
        const hasPullHandle =
          this.observableHandles.has(`counter-inc:${series.id}`) ||
          this.observableHandles.has(`counter-updown:${series.id}`);
        if (hasPullHandle && !this.pullOnlyKeys.has(key)) {
          hasMixedPushAndPull = true;
          break;
        }
      } else if (series.type === "Frequency") {
        if (this.observableHandles.has(`frequency:${series.id}`) && !this.pullOnlyKeys.has(key)) {
          hasMixedPushAndPull = true;
          break;
        }
      }
    }
    // Check if any non-pull series shares an id with a registered pull observable handle.
    if (!hasMixedPushAndPull && this.observableHandles.size > 0) {
      for (const [key, series] of this.entries()) {
        if (this.pullOnlyKeys.has(key)) continue;
        if (
          (series.type === "Gauge" && this.observableHandles.has(`gauge:${series.id}`)) ||
          (series.type === "Counter" &&
            (this.observableHandles.has(`counter-inc:${series.id}`) ||
              this.observableHandles.has(`counter-updown:${series.id}`))) ||
          (series.type === "Frequency" && this.observableHandles.has(`frequency:${series.id}`))
        ) {
          hasMixedPushAndPull = true;
          break;
        }
      }
    }

    if (!hasMixedPushAndPull) {
      try {
        const snapshots = Metric.snapshotUnsafe(this.snapshotContext);
        for (const snap of snapshots) {
          this.observeEntry(batchResult, snap.type, snap.id, attributesOf(snap.attributes), snap.state);
        }
        return;
      } catch {
        // One throwing getter must not drop healthy series; fall back to per-series isolation.
      }
    }

    for (const [key, series] of this.entries()) {
      if (!this.pullOnlyKeys.has(key)) continue;
      try {
        const state = series.hooks.get(this.snapshotContext);
        this.observeEntry(batchResult, series.type, series.id, attributesOf(series.attributes), state);
      } catch {
        // A series that cannot be read is left out of this collection.
      }
    }
  }

  private registerObservable(
    kind: PullKind,
    id: string,
    description: string | undefined,
    meter: Meter,
    sync: boolean,
  ): void {
    const key = `${kind}:${id}`;
    if (this.observableHandles.has(key)) return;
    const options = description === undefined ? {} : { description };
    let observable: Observable;
    switch (kind) {
      case "gauge":
        observable = meter.createObservableGauge(id, options);
        break;
      case "counter-inc":
      case "frequency":
        observable = meter.createObservableCounter(id, options);
        break;
      case "counter-updown":
        observable = meter.createObservableUpDownCounter(id, options);
        break;
    }
    this.observableHandles.set(key, observable);
    if (sync) {
      this.syncBatchCallback(meter);
    }
  }

  private bridgeObservable(key: string, metadata: Metadata, sync: boolean): void {
    const meter = this.meter();
    if (meter === undefined) return;
    if (!this.pullOnlyKeys.has(key)) return;
    if (metadata.type === "Gauge") {
      this.registerObservable("gauge", metadata.id, metadata.description, meter, sync);
      return;
    }
    if (metadata.type === "Counter") {
      const state = metadata.hooks.get(this.snapshotContext) as
        | { readonly incremental?: boolean }
        | undefined;
      this.registerObservable(
        state?.incremental === true ? "counter-inc" : "counter-updown",
        metadata.id,
        metadata.description,
        meter,
        sync,
      );
      return;
    }
    if (metadata.type === "Frequency") {
      this.registerObservable("frequency", metadata.id, metadata.description, meter, sync);
    }
  }

  private bridge(key: string, metadata: Metadata, pullOnly: boolean): void {
    const { id, description } = metadata;
    const options = description === undefined ? {} : { description };
    const attrs = attributesOf(metadata.attributes);
    if (pullOnly) {
      this.bridgeObservable(key, metadata, true);
      return;
    }
    switch (metadata.type) {
      case "Gauge": {
        this.wrap(
          metadata,
          (meter) => {
            const state = metadata.hooks.get(this.snapshotContext) as
              | { readonly value?: unknown }
              | undefined;
            if (state?.value === undefined) return;
            const gauge = this.instrument(`gauge:${id}`, () => meter.createGauge(id, options));
            gauge.record(numberOf(state.value), attrs);
          },
          true,
        );
        return;
      }
      case "Counter": {
        const state = metadata.hooks.get(this.snapshotContext) as { readonly incremental?: boolean };
        if (state.incremental === true) {
          this.wrap(metadata, (meter, input) => {
            const n = numberOf(input);
            if (n >= 0) {
              const counter = this.instrument(`counter:${id}`, () => meter.createCounter(id, options));
              counter.add(n, attrs);
            }
          });
        } else {
          this.wrap(metadata, (meter, input) => {
            const counter = this.instrument(`updown:${id}`, () => meter.createUpDownCounter(id, options));
            counter.add(numberOf(input), attrs);
          });
        }
        return;
      }
      case "Frequency": {
        this.wrap(metadata, (meter, input) => {
          const counter = this.instrument(`counter:${id}`, () => meter.createCounter(id, options));
          counter.add(1, { ...attrs, key: String(input) });
        });
        return;
      }
      case "Histogram": {
        const state = metadata.hooks.get(this.snapshotContext) as {
          readonly buckets?: readonly (readonly [number, number])[];
        };
        const boundaries = (state.buckets ?? []).map(([boundary]) => boundary);
        this.wrap(metadata, (meter, input) => {
          const histogram = this.instrument(`histogram:${id}`, () =>
            meter.createHistogram(id, {
              ...options,
              ...(boundaries.length === 0 ? {} : { advice: { explicitBucketBoundaries: boundaries } }),
            }),
          );
          histogram.record(numberOf(input), attrs);
        });
        return;
      }
      case "Summary": {
        this.wrap(metadata, (meter, input) => {
          const histogram = this.instrument(`histogram:${id}`, () => meter.createHistogram(id, options));
          histogram.record(numberOf((input as readonly [number, number])[0]), attrs);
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
 * Internal helper backing clientLayer: maintains one BridgeRegistry per dynamic telemetry source
 * and binds/re-binds its meterProvider as the telemetry ref attaches or changes.
 */
export function dynamicMetricsLayer(
  key: object,
  getTelemetry: () => Telemetry | undefined,
  subscribe?: (listener: (telemetry: Telemetry | undefined) => void) => void,
): Layer.Layer<never> {
  return Layer.sync(Metric.MetricRegistry, () => {
    let registry = registries.get(key);
    if (registry === undefined) {
      registry = new BridgeRegistry().bind(getTelemetry()?.meterProvider);
      registries.set(key, registry);
      subscribe?.((telemetry) => {
        registry?.bind(telemetry?.meterProvider);
      });
    } else {
      registry.bind(getTelemetry()?.meterProvider);
    }
    return registry;
  });
}

/**
 * A layer that bridges Effect metrics to telemetry.meterProvider. Every layer for one telemetry
 * shares one registry, so building the layer again keeps the series it has.
 */
export function metricsLayer(telemetry: Telemetry): Layer.Layer<never> {
  return Layer.sync(Metric.MetricRegistry, () => registryFor(telemetry.meterProvider));
}
