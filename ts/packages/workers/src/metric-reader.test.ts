import assert from "node:assert/strict";
import { test } from "node:test";
import { ExemplarStore, exemplarMetricExporter, exemplarsOf } from "@libo11y/core";
import { metrics, ROOT_CONTEXT, TraceFlags, trace } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import {
  AggregationTemporality,
  InstrumentType,
  MeterProvider,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { scheduleFlush, withFlushContext } from "./flush.ts";
import { FlushMetricReader } from "./metric-reader.ts";
import { createTelemetry, setup } from "./setup.ts";

function recordingExporter(
  outcome: "ok" | "fail" = "ok",
  temporality:
    | AggregationTemporality
    | ((t: InstrumentType) => AggregationTemporality) = AggregationTemporality.CUMULATIVE,
): PushMetricExporter & {
  readonly exported: ResourceMetrics[];
  outcome: "ok" | "fail";
  shutdowns: number;
} {
  const exported: ResourceMetrics[] = [];
  const exporter = {
    exported,
    outcome,
    shutdowns: 0,
    export(metrics: ResourceMetrics, cb: (r: ExportResult) => void) {
      exported.push(metrics);
      cb(
        exporter.outcome === "ok"
          ? { code: ExportResultCode.SUCCESS }
          : { code: ExportResultCode.FAILED, error: new Error("down") },
      );
    },
    forceFlush: async () => {},
    shutdown: async () => {
      exporter.shutdowns++;
    },
    selectAggregationTemporality: (t: InstrumentType) =>
      typeof temporality === "function" ? temporality(t) : temporality,
  };
  return exporter;
}

function controlledExporter(): PushMetricExporter & {
  readonly exported: ResourceMetrics[];
  readonly pending: { readonly metrics: ResourceMetrics; resolve(r: ExportResult): void }[];
  waitFor(count: number): Promise<void>;
} {
  const exported: ResourceMetrics[] = [];
  const pending: { readonly metrics: ResourceMetrics; resolve(r: ExportResult): void }[] = [];
  const waiters: (() => void)[] = [];
  const notify = (): void => {
    for (const w of waiters.splice(0)) w();
  };
  return {
    exported,
    pending,
    export(metrics: ResourceMetrics, cb: (r: ExportResult) => void) {
      exported.push(metrics);
      pending.push({ metrics, resolve: cb });
      notify();
    },
    waitFor(count: number): Promise<void> {
      if (pending.length >= count) return Promise.resolve();
      return new Promise((resolve) => {
        const check = (): void => {
          if (pending.length >= count) resolve();
          else waiters.push(check);
        };
        waiters.push(check);
      });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
    selectAggregationTemporality: () => AggregationTemporality.CUMULATIVE,
  };
}

function sumOf(metrics: ResourceMetrics): number {
  const point = metrics.scopeMetrics[0]?.metrics[0]?.dataPoints[0];
  return point?.value as number;
}

test("a flush exports at most once per interval, and every export is cumulative", async () => {
  let now = 1_000_000;
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({
    exporter,
    intervalMillis: 15_000,
    timeoutMillis: 1000,
    now: () => now,
  });
  const provider = new MeterProvider({ readers: [reader] });
  const counter = provider.getMeter("t").createCounter("orders");

  counter.add(1);
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1, "the first flush exports");
  assert.equal(sumOf(exporter.exported[0] as ResourceMetrics), 1);

  counter.add(2);
  now += 5_000;
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1, "a flush inside the interval exports nothing");

  now += 10_000;
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2, "a flush after the interval exports");
  const second = exporter.exported[1] as ResourceMetrics;
  assert.equal(sumOf(second), 3, "the skipped flush lost nothing: the sum is cumulative");
  assert.equal(second.scopeMetrics[0]?.metrics[0]?.aggregationTemporality, AggregationTemporality.CUMULATIVE);

  counter.add(4);
  now += 1;
  await provider.shutdown();
  assert.equal(exporter.exported.length, 3, "shutdown exports changed metrics");
  assert.equal(sumOf(exporter.exported[2] as ResourceMetrics), 7);
  assert.equal(exporter.shutdowns, 1);
});

test("concurrent non-forced flushes with interval > 0 guard concurrent collection and export once", async () => {
  const now = 1_000_000;
  let collects = 0;
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({
    exporter,
    intervalMillis: 15_000,
    timeoutMillis: 1000,
    now: () => now,
  });
  const origCollect = reader.collect.bind(reader);
  reader.collect = (opts) => {
    collects++;
    return origCollect(opts);
  };
  const provider = new MeterProvider({ readers: [reader] });
  const counter = provider.getMeter("t").createCounter("concurrent");
  counter.add(1);

  await Promise.all([provider.forceFlush(), provider.forceFlush()]);
  assert.equal(collects, 1, "only one concurrent non-forced flush collects within the 15 s window");
  assert.equal(exporter.exported.length, 1);
  await provider.shutdown();
});

test("empty or unchanged collection does not consume the export interval", async () => {
  let now = 1_000_000;
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({
    exporter,
    intervalMillis: 15_000,
    timeoutMillis: 1000,
    now: () => now,
  });
  const provider = new MeterProvider({ readers: [reader] });
  const counter = provider.getMeter("t").createCounter("first");

  // Empty flush before any measurement does not start the 15 s window.
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 0);

  // First measurement 1 ms later exports immediately.
  now += 1;
  counter.add(1);
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1);

  // Advance past the interval; unchanged snapshot does not consume the next window.
  now += 15_000;
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1);

  // Next measurement 1 ms later exports immediately.
  now += 1;
  counter.add(1);
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);

  await provider.shutdown();
});

test("abandoned collect() guard expires after timeoutMillis so subsequent non-forced flushes recover", async () => {
  let now = 1_000_000;
  let calls = 0;
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({
    exporter,
    intervalMillis: 15_000,
    timeoutMillis: 1_000,
    now: () => now,
  });
  const origCollect = reader.collect.bind(reader);
  reader.collect = (opts) => {
    calls++;
    if (calls === 1) {
      // Simulate workerd cancelling an invocation whose observable callback never settles.
      return new Promise(() => {});
    }
    return origCollect(opts);
  };
  const provider = new MeterProvider({ readers: [reader] });
  const counter = provider.getMeter("t").createCounter("abandoned");
  counter.add(1);

  // Start an abandoned flush; do not await it.
  void provider.forceFlush();
  assert.equal(calls, 1);

  // Inside timeoutMillis, a concurrent non-forced flush is skipped by the guard.
  now += 500;
  await provider.forceFlush();
  assert.equal(calls, 1);
  assert.equal(exporter.exported.length, 0);

  // Once timeoutMillis elapses, the stale guard expires and the next non-forced flush exports.
  now += 500;
  await provider.forceFlush();
  assert.equal(calls, 2);
  assert.equal(exporter.exported.length, 1);
  assert.equal(sumOf(exporter.exported[0] as ResourceMetrics), 1);

  await provider.shutdown();
});

test("interval 0 skips read-only flushes and unchanged cumulative snapshots, exporting only on change", async () => {
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({ exporter, intervalMillis: 0, timeoutMillis: 1000 });
  const provider = new MeterProvider({ readers: [reader] });
  const counter = provider.getMeter("t").createCounter("c");

  // Read-only before any measurement: 0 exports.
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 0);

  // Mutated counter: 1 export.
  counter.add(1);
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1);
  assert.equal(sumOf(exporter.exported[0] as ResourceMetrics), 1);

  // Unchanged second and third flushes: 0 additional exports.
  await provider.forceFlush();
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1);

  // Mutated again: exports immediately.
  counter.add(2);
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);
  assert.equal(sumOf(exporter.exported[1] as ResourceMetrics), 3);

  await provider.shutdown();
  assert.equal(exporter.exported.length, 2, "clean shutdown skips unchanged cumulative snapshot");
});

test("failed cumulative export retries on the next flush even with no new measurements", async () => {
  let now = 50_000;
  const exporter = recordingExporter("fail");
  const reader = new FlushMetricReader({
    exporter,
    intervalMillis: 0,
    timeoutMillis: 1000,
    now: () => now,
  });
  const provider = new MeterProvider({ readers: [reader] });
  provider.getMeter("t").createCounter("c").add(1);

  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1);

  // Collector comes back up: next flush retries without needing another counter.add().
  exporter.outcome = "ok";
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);

  // Now that export succeeded, a subsequent unchanged flush skips.
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);

  // Skewed clock still counts as due.
  now -= 10_000;
  assert.equal(reader.due(), true);
  await provider.shutdown();
});

test("concurrent in-flight dedupe prevents stampedes while never losing 1 -> 2 -> 1 transitions", async () => {
  const exporter = controlledExporter();
  const reader = new FlushMetricReader({ exporter, intervalMillis: 0, timeoutMillis: 1000 });
  const provider = new MeterProvider({ readers: [reader] });
  const gauge = provider.getMeter("t").createGauge("level");

  // Confirm initial snapshot: level = 1.
  gauge.record(1);
  const f1 = provider.forceFlush();
  await exporter.waitFor(1);
  assert.equal(exporter.pending.length, 1);
  exporter.pending.shift()?.resolve({ code: ExportResultCode.SUCCESS });
  await f1;

  // Transition to 2 and start slow export #2.
  gauge.record(2);
  const f2 = provider.forceFlush();
  await exporter.waitFor(1);
  assert.equal(exporter.exported.length, 2);
  assert.equal(exporter.pending.length, 1);

  // Concurrent read-only flush while level=2 is in flight -> skipped (no stampede!).
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);

  // Intervening transition 2 -> 1 while export #2 is still in flight -> MUST dispatch!
  gauge.record(1);
  const f3 = provider.forceFlush();
  await exporter.waitFor(2);
  assert.equal(exporter.exported.length, 3);
  assert.equal(sumOf(exporter.exported[2] as ResourceMetrics), 1);
  assert.equal(exporter.pending.length, 2);

  // Complete export #3 (level=1, seq=3) BEFORE export #2 (level=2, seq=2) out of order.
  const [req2, req3] = exporter.pending;
  req3?.resolve({ code: ExportResultCode.SUCCESS });
  await f3;
  req2?.resolve({ code: ExportResultCode.SUCCESS });
  await f2;

  // lastExportedKey must stay at seq=3 (level=1), so a read-only flush at level=1 skips!
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 3);

  await provider.shutdown();
});

test("post-collection writes during async export are not lost", async () => {
  const exporter = controlledExporter();
  const reader = new FlushMetricReader({ exporter, intervalMillis: 0, timeoutMillis: 1000 });
  const provider = new MeterProvider({ readers: [reader] });
  const counter = provider.getMeter("t").createCounter("events");

  counter.add(1);
  const firstFlush = provider.forceFlush();
  await exporter.waitFor(1);
  assert.equal(exporter.pending.length, 1);

  // Write happens after collect() while export #1 is still in flight.
  counter.add(1);
  exporter.pending.shift()?.resolve({ code: ExportResultCode.SUCCESS });
  await firstFlush;

  // Next flush sees counter=2 !== lastExportedKey (1) and exports it.
  const secondFlush = provider.forceFlush();
  await exporter.waitFor(1);
  assert.equal(exporter.exported.length, 2);
  assert.equal(sumOf(exporter.exported[1] as ResourceMetrics), 2);
  exporter.pending.shift()?.resolve({ code: ExportResultCode.SUCCESS });
  await secondFlush;

  await provider.shutdown();
});

test("unchanged cumulative gauge with a new pending exemplar still exports", async () => {
  const store = new ExemplarStore({ filter: "trace_based" });
  const rawExporter = recordingExporter();
  const wrapped = exemplarMetricExporter(rawExporter, store);
  const reader = new FlushMetricReader({
    exporter: wrapped,
    exemplars: store,
    intervalMillis: 0,
    timeoutMillis: 1000,
  });
  const provider = new MeterProvider({ readers: [reader] });
  const gauge = provider.getMeter("m").createGauge("temp");

  const spanCtxA = trace.setSpanContext(ROOT_CONTEXT, {
    traceId: "11111111111111111111111111111111",
    spanId: "1111111111111111",
    traceFlags: TraceFlags.SAMPLED,
  });
  const spanCtxB = trace.setSpanContext(ROOT_CONTEXT, {
    traceId: "22222222222222222222222222222222",
    spanId: "2222222222222222",
    traceFlags: TraceFlags.SAMPLED,
  });

  // First measurement: temp = 42 under span A.
  gauge.record(42);
  store.offer({
    scope: "m\u0000\u0000",
    instrument: "temp",
    kind: "gauge",
    value: 42,
    attributes: {},
    context: spanCtxA,
  });
  await provider.forceFlush();
  assert.equal(rawExporter.exported.length, 1);
  const firstPoint = rawExporter.exported[0]?.scopeMetrics[0]?.metrics[0]?.dataPoints[0];
  assert.equal(exemplarsOf(firstPoint as never)[0]?.traceId, "11111111111111111111111111111111");

  // Second measurement: SAME gauge value 42, new sampled span B -> MUST export with exemplar B!
  gauge.record(42);
  store.offer({
    scope: "m\u0000\u0000",
    instrument: "temp",
    kind: "gauge",
    value: 42,
    attributes: {},
    context: spanCtxB,
  });
  await provider.forceFlush();
  assert.equal(rawExporter.exported.length, 2);
  const secondPoint = rawExporter.exported[1]?.scopeMetrics[0]?.metrics[0]?.dataPoints[0];
  assert.equal(exemplarsOf(secondPoint as never)[0]?.traceId, "22222222222222222222222222222222");

  // Read-only third flush (no new measurement, no pending exemplars) -> skips!
  await provider.forceFlush();
  assert.equal(rawExporter.exported.length, 2);

  await provider.shutdown();
});

test("DELTA and lowmemory temporality always export delta points and never suppress identical +1 deltas", async () => {
  const deltaExporter = recordingExporter("ok", AggregationTemporality.DELTA);
  const deltaReader = new FlushMetricReader({
    exporter: deltaExporter,
    intervalMillis: 0,
    timeoutMillis: 1000,
  });
  const deltaProvider = new MeterProvider({ readers: [deltaReader] });
  const deltaCounter = deltaProvider.getMeter("t").createCounter("jobs");

  deltaCounter.add(1);
  await deltaProvider.forceFlush();
  assert.equal(deltaExporter.exported.length, 1);

  // Identical +1 delta in next invocation -> MUST still export!
  deltaCounter.add(1);
  await deltaProvider.forceFlush();
  assert.equal(deltaExporter.exported.length, 2);

  // Read-only flush with zero new delta points -> skips.
  await deltaProvider.forceFlush();
  assert.equal(deltaExporter.exported.length, 2);

  await deltaProvider.shutdown();

  // lowmemory: COUNTER is DELTA, GAUGE is CUMULATIVE.
  const lowExporter = recordingExporter("ok", (t) =>
    t === InstrumentType.COUNTER ? AggregationTemporality.DELTA : AggregationTemporality.CUMULATIVE,
  );
  const lowReader = new FlushMetricReader({
    exporter: lowExporter,
    intervalMillis: 0,
    timeoutMillis: 1000,
  });
  const lowProvider = new MeterProvider({ readers: [lowReader] });
  const lowCounter = lowProvider.getMeter("t").createCounter("jobs");
  const lowGauge = lowProvider.getMeter("t").createGauge("depth");

  lowCounter.add(1);
  lowGauge.record(5);
  await lowProvider.forceFlush();
  assert.equal(lowExporter.exported.length, 1);

  // Read-only flush: delta counter drained, cumulative gauge unchanged -> skips!
  await lowProvider.forceFlush();
  assert.equal(lowExporter.exported.length, 1);

  // Another +1 delta with unchanged gauge -> exports!
  lowCounter.add(1);
  await lowProvider.forceFlush();
  assert.equal(lowExporter.exported.length, 2);

  await lowProvider.shutdown();
});

test("changing cumulative observable exports while unchanged cumulative observable skips", async () => {
  let value = 10;
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({ exporter, intervalMillis: 0, timeoutMillis: 1000 });
  const provider = new MeterProvider({ readers: [reader] });
  const obs = provider.getMeter("t").createObservableGauge("queue.depth");
  obs.addCallback((res) => res.observe(value));

  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1);
  assert.equal(sumOf(exporter.exported[0] as ResourceMetrics), 10);

  // Value unchanged -> skips.
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 1);

  // Value changes -> exports.
  value = 25;
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);
  assert.equal(sumOf(exporter.exported[1] as ResourceMetrics), 25);

  await provider.shutdown();
});

test("mixed fetch (throttled) and queue/scheduled (forceMetrics: true) flushes do not race", async () => {
  let now = 100_000;
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({
    exporter,
    intervalMillis: 15_000,
    timeoutMillis: 1000,
    now: () => now,
  });
  const provider = new MeterProvider({ readers: [reader] });
  const counter = provider.getMeter("t").createCounter("mixed");

  // Initial fetch flushes counter=1.
  counter.add(1);
  await withFlushContext({ forceMetrics: false, deadlineAt: now + 5000 }, () => provider.forceFlush());
  assert.equal(exporter.exported.length, 1);

  // 2 s later: counter increments to 2.
  now += 2_000;
  counter.add(1);

  // Concurrent throttled fetch flush (must skip) + forced queue flush (must export counter=2!).
  await Promise.all([
    withFlushContext({ forceMetrics: false, deadlineAt: now + 5000 }, () => provider.forceFlush()),
    withFlushContext({ forceMetrics: true, deadlineAt: now + 5000 }, () => provider.forceFlush()),
  ]);
  assert.equal(exporter.exported.length, 2);
  assert.equal(sumOf(exporter.exported[1] as ResourceMetrics), 2);

  // Another forced queue flush with no changes still skips unchanged cumulative snapshot!
  await withFlushContext({ forceMetrics: true, deadlineAt: now + 5000 }, () => provider.forceFlush());
  assert.equal(exporter.exported.length, 2);

  await provider.shutdown();
});

test("snapshot-diffing covers global metrics.getMeter() and ViolationRecorder under setup()", async () => {
  const metricPosts: Request[] = [];
  const telemetry = await setup({
    serviceName: "dirty-global",
    environment: "test",
    console: false,
    // Default metricsFlushIntervalMillis is 0 (flush-on-change).
    exporter: {
      endpoint: "http://collector.test",
      fetch: async (req) => {
        if (req.url.endsWith("/v1/metrics")) metricPosts.push(req);
        return new Response("{}", { status: 200 });
      },
    },
  });
  const ctx = { waitUntil: () => {} };
  try {
    // 1. Read-only flush -> 0 metric POSTs.
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts.length, 0);

    // 2. Global metrics.getMeter() write -> 1 metric POST.
    metrics.getMeter("app").createCounter("app.writes").add(1);
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts.length, 1);

    // 3. Read-only flush -> still 1 metric POST.
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts.length, 1);

    // 4. Policy violation (secret key on logger) increments o11y.schema.violations -> exports!
    telemetry.logger.info("leaked", { "http.request.header.authorization": "Bearer super-secret" });
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts.length, 2);

    // 5. Read-only flush -> still 2 metric POSTs.
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts.length, 2);
  } finally {
    await telemetry.shutdown();
  }
});

test("createTelemetry defaults metricsFlushIntervalMillis to 0 (flush-on-change)", async () => {
  let metricPosts = 0;
  const telemetry = await createTelemetry({
    serviceName: "default-zero",
    environment: "test",
    console: false,
    exporter: {
      endpoint: "http://collector.test",
      fetch: async (req) => {
        if (req.url.endsWith("/v1/metrics")) metricPosts++;
        return new Response("{}", { status: 200 });
      },
    },
  });
  const ctx = { waitUntil: () => {} };
  try {
    const c = telemetry.meterProvider.getMeter("m").createCounter("m.hits");
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts, 0);
    c.add(1);
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts, 1);
    await scheduleFlush(ctx, telemetry);
    assert.equal(metricPosts, 1);
  } finally {
    await telemetry.shutdown();
  }
});
