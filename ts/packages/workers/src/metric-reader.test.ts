import assert from "node:assert/strict";
import { test } from "node:test";
import { ExportResultCode } from "@opentelemetry/core";
import {
  AggregationTemporality,
  MeterProvider,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { FlushMetricReader } from "./metric-reader.ts";

function recordingExporter(outcome: "ok" | "fail" = "ok"): PushMetricExporter & {
  readonly exported: ResourceMetrics[];
  shutdowns: number;
} {
  const exported: ResourceMetrics[] = [];
  const exporter = {
    exported,
    shutdowns: 0,
    export(metrics: ResourceMetrics, cb: (r: { code: ExportResultCode; error?: Error }) => void) {
      exported.push(metrics);
      cb(
        outcome === "ok"
          ? { code: ExportResultCode.SUCCESS }
          : { code: ExportResultCode.FAILED, error: new Error("down") },
      );
    },
    forceFlush: async () => {},
    shutdown: async () => {
      exporter.shutdowns++;
    },
    selectAggregationTemporality: () => AggregationTemporality.CUMULATIVE,
  };
  return exporter;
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
  assert.equal(exporter.exported.length, 3, "shutdown always exports");
  assert.equal(sumOf(exporter.exported[2] as ResourceMetrics), 7);
  assert.equal(exporter.shutdowns, 1);
});

test("an interval of 0 exports on every flush, and nothing is exported before a measurement", async () => {
  const exporter = recordingExporter();
  const reader = new FlushMetricReader({ exporter, intervalMillis: 0, timeoutMillis: 1000 });
  const provider = new MeterProvider({ readers: [reader] });
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 0);
  provider.getMeter("t").createCounter("c").add(1);
  await provider.forceFlush();
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);
  await provider.shutdown();
});

test("a clock that went backwards is due, and a failed export never rejects the flush", async () => {
  let now = 50_000;
  const exporter = recordingExporter("fail");
  const reader = new FlushMetricReader({
    exporter,
    intervalMillis: 15_000,
    timeoutMillis: 1000,
    now: () => now,
  });
  const provider = new MeterProvider({ readers: [reader] });
  provider.getMeter("t").createCounter("c").add(1);
  await provider.forceFlush();
  now -= 10_000;
  assert.equal(reader.due(), true);
  await provider.forceFlush();
  assert.equal(exporter.exported.length, 2);
  await provider.shutdown();
});
