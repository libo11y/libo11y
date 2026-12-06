/**
 * Loud upgrade canary pinning the exact Effect 4.2.0 MetricRegistry, Metric.registerUnsafe, and
 * Metric.snapshotUnsafe runtime contracts that @libo11y/effect/src/metrics.ts relies on.
 *
 * If an Effect upgrade changes any of these internals (for example, changing MetricRegistry's Map
 * contract, storing different no-op hooks for registerUnsafe, or changing how metadata.hooks is
 * read on first registration), these tests fail immediately with a clear diagnostic.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecorder } from "@libo11y/test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { constVoid } from "effect/Function";
import * as Metric from "effect/Metric";
import { clientLayer, createTelemetryRef, layer } from "./index.ts";

test("Effect MetricRegistry stores metadata via Map.set and reads hooks from metadata on first update", () => {
  const seenKeys: string[] = [];
  const registry = new (class extends Map<string, Metric.Metric.Metadata<unknown, unknown>> {
    override set(key: string, value: Metric.Metric.Metadata<unknown, unknown>): this {
      seenKeys.push(key);
      return super.set(key, value);
    }
  })();

  const ctx = Context.make(Metric.MetricRegistry, registry);
  const counter = Metric.counter("canary.push.counter", { incremental: true });
  counter.updateUnsafe(3, ctx);

  assert.equal(seenKeys.length, 1);
  const metadata = registry.get(seenKeys[0] as string);
  assert.ok(metadata !== undefined, "MetricRegistry must store metadata under the key passed to set()");
  assert.equal(metadata.id, "canary.push.counter");
  assert.equal(metadata.type, "Counter");
  assert.notEqual(metadata.hooks.update, constVoid, "push Counter must install a non-constVoid update hook");
  assert.equal((metadata.hooks.get(ctx) as Metric.CounterState<number>).count, 3);
});

test("Effect Metric.registerUnsafe installs constVoid for update and modify and preserves get", () => {
  const registry = new Map<string, Metric.Metric.Metadata<unknown, unknown>>();
  const ctx = Context.make(Metric.MetricRegistry, registry);
  let total = 41;

  const counter = Metric.counter("canary.pull.counter", { incremental: true });
  const reg = Metric.registerUnsafe(counter, ctx, {
    get: () => ({ count: total, incremental: true }),
    update: () => {
      throw new Error("registerUnsafe must not invoke caller update");
    },
    modify: () => {
      throw new Error("registerUnsafe must not invoke caller modify");
    },
  });

  const [metadata] = [...registry.values()];
  assert.ok(metadata !== undefined, "registerUnsafe must insert metadata into MetricRegistry");
  assert.equal(
    metadata.hooks.update,
    constVoid,
    "Effect 4.2 contract changed: registerUnsafe no longer sets hooks.update === constVoid",
  );
  assert.equal(
    metadata.hooks.modify,
    constVoid,
    "Effect 4.2 contract changed: registerUnsafe no longer sets hooks.modify === constVoid",
  );

  const snap1 = Metric.snapshotUnsafe(ctx);
  assert.equal(snap1.length, 1);
  assert.deepEqual(snap1[0]?.state, { count: 41, incremental: true });

  total = 99;
  const snap2 = Metric.snapshotUnsafe(ctx);
  assert.deepEqual(snap2[0]?.state, { count: 99, incremental: true });

  reg.remove();
  assert.equal(registry.size, 0, "registration.remove() must delete the series from MetricRegistry");
});

test("metricsLayer bridges Metric.registerUnsafe pull-only incremental Counter, non-incremental Counter, Frequency, and Gauge", async () => {
  const rec = await createRecorder();
  try {
    let incCount = 10;
    let upDownCount = -4;
    const freqMap = new Map<string, number>([
      ["ok", 5],
      ["err", 2],
    ]);
    let gaugeVal = 77;

    const incCounter = Metric.counter("pull.inc", {
      description: "Pull incremental counter",
      incremental: true,
    });
    const upDownCounter = Metric.counter("pull.updown", {
      description: "Pull up-down counter",
      incremental: false,
    });
    const frequency = Metric.frequency("pull.freq", { description: "Pull frequency" });
    const gauge = Metric.gauge("pull.gauge", { description: "Pull gauge" });

    let removeInc: (() => void) | undefined;
    await Effect.runPromise(
      Effect.gen(function* () {
        const ctx = yield* Effect.context<never>();
        const regInc = Metric.registerUnsafe(Metric.withAttributes(incCounter, { env: "test" }), ctx, {
          get: () => ({ count: incCount, incremental: true }),
          update: constVoid,
          modify: constVoid,
        });
        removeInc = regInc.remove;
        Metric.registerUnsafe(upDownCounter, ctx, {
          get: () => ({ count: upDownCount, incremental: false }),
          update: constVoid,
          modify: constVoid,
        });
        Metric.registerUnsafe(frequency, ctx, {
          get: () => ({ occurrences: freqMap }),
          update: constVoid,
          modify: constVoid,
        });
        Metric.registerUnsafe(gauge, ctx, {
          get: () => ({ value: gaugeVal }),
          update: constVoid,
          modify: constVoid,
        });
      }).pipe(Effect.provide(layer(rec.telemetry))),
    );

    const first = await rec.metrics();
    const findMetric = (collected: Awaited<ReturnType<typeof rec.metrics>>, name: string) =>
      collected.scopeMetrics.flatMap((s) => s.metrics).find((m) => m.descriptor.name === name);

    const mInc = findMetric(first, "pull.inc");
    assert.equal(mInc?.descriptor.description, "Pull incremental counter");
    assert.equal(mInc?.dataPoints[0]?.value, 10);
    assert.equal(mInc?.dataPoints[0]?.attributes.env, "test");

    const mUpDown = findMetric(first, "pull.updown");
    assert.equal(mUpDown?.dataPoints[0]?.value, -4);

    const mFreq = findMetric(first, "pull.freq");
    assert.deepEqual(
      new Map(mFreq?.dataPoints.map((p) => [p.attributes.key, p.value])),
      new Map([
        ["ok", 5],
        ["err", 2],
      ]),
    );

    const mGauge = findMetric(first, "pull.gauge");
    assert.equal(mGauge?.dataPoints[0]?.value, 77);

    // Mutate pull sources and verify subsequent collection reflects new values and removal.
    incCount = 25;
    upDownCount = 8;
    freqMap.set("ok", 9);
    gaugeVal = 88;
    const second = await rec.metrics();
    assert.equal(findMetric(second, "pull.inc")?.dataPoints[0]?.value, 25);
    assert.equal(findMetric(second, "pull.updown")?.dataPoints[0]?.value, 8);
    assert.equal(
      findMetric(second, "pull.freq")?.dataPoints.find((p) => p.attributes.key === "ok")?.value,
      9,
    );
    assert.equal(findMetric(second, "pull.gauge")?.dataPoints[0]?.value, 88);

    // Removing the pull registration stops observing it on subsequent collections (cumulative OTel
    // metric processors retain the last recorded value, so further mutations are not observed).
    removeInc?.();
    incCount = 999;
    const third = await rec.metrics();
    assert.equal(findMetric(third, "pull.inc")?.dataPoints[0]?.value, 25);
  } finally {
    await rec.shutdown();
  }
});

test("metricsLayer isolates a throwing pull getter so healthy pull series still export", async () => {
  const rec = await createRecorder();
  try {
    const broken = Metric.gauge("pull.broken");
    const healthy = Metric.counter("pull.healthy", { incremental: true });

    await Effect.runPromise(
      Effect.gen(function* () {
        const ctx = yield* Effect.context<never>();
        Metric.registerUnsafe(broken, ctx, {
          get: () => {
            throw new Error("boom");
          },
          update: constVoid,
          modify: constVoid,
        });
        Metric.registerUnsafe(healthy, ctx, {
          get: () => ({ count: 7, incremental: true }),
          update: constVoid,
          modify: constVoid,
        });
      }).pipe(Effect.provide(layer(rec.telemetry))),
    );

    const collected = await rec.metrics();
    const mHealthy = collected.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === "pull.healthy");
    assert.equal(mHealthy?.dataPoints[0]?.value, 7);
  } finally {
    await rec.shutdown();
  }
});

test("metricsLayer batch observable callback invokes each pull getter once per collection (O(N), not O(N^2))", async () => {
  const rec = await createRecorder();
  try {
    let callsA = 0;
    let callsB = 0;
    const gaugeA = Metric.gauge("batch.gauge.a");
    const gaugeB = Metric.gauge("batch.gauge.b");

    await Effect.runPromise(
      Effect.gen(function* () {
        const ctx = yield* Effect.context<never>();
        Metric.registerUnsafe(gaugeA, ctx, {
          get: () => {
            callsA++;
            return { value: 11 };
          },
          update: constVoid,
          modify: constVoid,
        });
        Metric.registerUnsafe(gaugeB, ctx, {
          get: () => {
            callsB++;
            return { value: 22 };
          },
          update: constVoid,
          modify: constVoid,
        });
      }).pipe(Effect.provide(layer(rec.telemetry))),
    );

    callsA = 0;
    callsB = 0;
    const collected = await rec.metrics();
    const find = (name: string) =>
      collected.scopeMetrics.flatMap((s) => s.metrics).find((m) => m.descriptor.name === name);
    assert.equal(find("batch.gauge.a")?.dataPoints[0]?.value, 11);
    assert.equal(find("batch.gauge.b")?.dataPoints[0]?.value, 22);
    assert.equal(callsA, 1, "gaugeA getter must be called exactly once per collection");
    assert.equal(callsB, 1, "gaugeB getter must be called exactly once per collection");
  } finally {
    await rec.shutdown();
  }
});

test("clientLayer detaches observable callbacks on ref clear/switch and does not double-register on rebind", async () => {
  const rec1 = await createRecorder();
  const rec2 = await createRecorder();
  try {
    const ref = createTelemetryRef(rec1.telemetry);
    const cLayer = clientLayer(ref);
    let value = 10;
    let reads = 0;
    const g = Metric.gauge("rebind.gauge");

    await Effect.runPromise(
      Effect.gen(function* () {
        const ctx = yield* Effect.context<never>();
        Metric.registerUnsafe(g, ctx, {
          get: () => {
            reads++;
            return { value };
          },
          update: constVoid,
          modify: constVoid,
        });
      }).pipe(Effect.provide(cLayer)),
    );

    const findGauge = (collected: Awaited<ReturnType<typeof rec1.metrics>>) =>
      collected.scopeMetrics.flatMap((s) => s.metrics).find((m) => m.descriptor.name === "rebind.gauge")
        ?.dataPoints[0]?.value;

    reads = 0;
    assert.equal(findGauge(await rec1.metrics()), 10);
    assert.equal(reads, 1);

    // Clear ref -> rec1 must stop invoking the callback.
    ref.set(undefined);
    value = 99;
    reads = 0;
    await rec1.metrics();
    assert.equal(reads, 0, "detaching ref must remove batch observable callback from old meter");

    // Rebind back to rec1 -> must register exactly ONE callback (not two).
    ref.set(rec1.telemetry);
    value = 42;
    reads = 0;
    assert.equal(findGauge(await rec1.metrics()), 42);
    assert.equal(reads, 1, "rebinding to the same meter must not duplicate callbacks");

    // Switch to rec2 -> rec1 stops reading, rec2 reads once.
    ref.set(rec2.telemetry);
    value = 77;
    reads = 0;
    await rec1.metrics();
    assert.equal(reads, 0, "switching to rec2 must detach callback from rec1");
    assert.equal(findGauge(await rec2.metrics()), 77);
    assert.equal(reads, 1, "rec2 must invoke callback exactly once");
  } finally {
    await rec1.shutdown();
    await rec2.shutdown();
  }
});
