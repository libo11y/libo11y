/**
 * setup against the in-process OTLP sink of @libo11y/test, through the global fetch, as a Worker
 * would export to a collector: one telemetry per isolate, every signal on a scheduled flush, and
 * the log correlated with its span.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { O11yError } from "@libo11y/core";
import { startOtlpSink } from "@libo11y/test";
import { trace } from "@opentelemetry/api";
import { scheduleFlush } from "./flush.ts";
import { createTelemetry, setup } from "./setup.ts";

type Json = Record<string, unknown>;

function flat(requests: readonly unknown[], resource: string, scope: string, items: string): Json[] {
  return (requests as Json[]).flatMap((req) =>
    ((req[resource] ?? []) as Json[]).flatMap((r) =>
      ((r[scope] ?? []) as Json[]).flatMap((s) => (s[items] ?? []) as Json[]),
    ),
  );
}

function resourceAttrs(requests: readonly unknown[], resource: string): Record<string, unknown> {
  const first = ((requests[0] as Json)[resource] as Json[])[0] as Json;
  const attrs = ((first.resource as Json).attributes ?? []) as { key: string; value: Json }[];
  return Object.fromEntries(attrs.map((a) => [a.key, Object.values(a.value)[0]]));
}

test("setup exports every signal on a scheduled flush, with the log correlated to its span", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "worker-api",
    environment: "test",
    console: false,
    metricsFlushIntervalMillis: 0,
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.url, OTEL_RESOURCE_ATTRIBUTES: "service.namespace=teeming" },
  });
  try {
    const orders = telemetry.meterProvider.getMeter("worker").createCounter("worker.orders");
    trace.getTracer("worker").startActiveSpan("handle", (span) => {
      telemetry.logger.info("handled", { "order.id": "o-1" });
      orders.add(2, { "payment.method": "card" });
      span.end();
    });
    const waited: Promise<unknown>[] = [];
    const report = await scheduleFlush({ waitUntil: (p) => waited.push(p) }, telemetry);
    assert.equal(waited.length, 1, "the flush went to waitUntil");
    assert.deepEqual(report.errors, []);
    await sink.waitFor("traces");
    await sink.waitFor("logs");
    await sink.waitFor("metrics");

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const span = spans.find((s) => s.name === "handle");
    assert.ok(span, "the span arrived");
    const logs = flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const log = logs.find((l) => (l.body as Json | undefined)?.stringValue === "handled");
    assert.ok(log, "the log arrived");
    assert.equal(log.traceId, span.traceId);
    assert.equal(log.spanId, span.spanId);
    const metrics = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");
    const counter = metrics.find((m) => m.name === "worker.orders") as Json | undefined;
    assert.ok(counter, "the metric arrived");
    assert.equal((counter.sum as Json).aggregationTemporality, 2, "CUMULATIVE");

    const resource = resourceAttrs(sink.traces(), "resourceSpans");
    assert.equal(resource["service.name"], "worker-api");
    assert.equal(resource["service.namespace"], "teeming");
    assert.equal(resource["cloud.provider"], "cloudflare");
    assert.match(String(resource["service.instance.id"]), /^[0-9a-f-]{36}$/);
    assert.ok(sink.requests().every((r) => r.contentType === "application/x-protobuf"));
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("setup is one telemetry per isolate, shared by concurrent first calls, until it shuts down", async () => {
  const options = { serviceName: "memo", environment: "test", hermetic: true, console: false } as const;
  const a = setup(options);
  const b = setup({ ...options, serviceName: "ignored" });
  assert.equal(a, b);
  const first = await a;
  assert.equal(await setup(options), first);
  assert.equal(first.resource.attributes["service.name"], "memo");
  await first.shutdown();
  const second = await setup(options);
  assert.notEqual(second, first, "a shut-down telemetry is replaced");
  await second.shutdown();
});

test("a setup that fails rejects with O11yError, and the next call tries again", async () => {
  await assert.rejects(setup({ environment: "test", hermetic: true, console: false }), (err: unknown) => {
    assert.ok(err instanceof O11yError);
    assert.equal(err.code, "NO_SERVICE_NAME");
    return true;
  });
  const telemetry = await setup({
    serviceName: "retry",
    environment: "test",
    hermetic: true,
    console: false,
  });
  assert.equal(telemetry.resource.attributes["service.name"], "retry");
  await telemetry.shutdown();
});

test("OTEL_SERVICE_NAME comes from the env bindings, never from the process environment", async () => {
  const before = process.env.OTEL_SERVICE_NAME;
  process.env.OTEL_SERVICE_NAME = "from-process";
  try {
    const telemetry = await createTelemetry({
      environment: "test",
      console: false,
      env: {
        OTEL_SERVICE_NAME: "from-bindings",
        OTEL_TRACES_EXPORTER: "none",
        OTEL_METRICS_EXPORTER: "none",
        OTEL_LOGS_EXPORTER: "none",
      },
    });
    assert.equal(telemetry.resource.attributes["service.name"], "from-bindings");
    await telemetry.shutdown();
    await assert.rejects(
      createTelemetry({
        environment: "test",
        console: false,
        hermetic: true,
        env: { OTEL_SERVICE_NAME: "x" },
      }),
      (err: unknown) => err instanceof O11yError && err.code === "NO_SERVICE_NAME",
    );
  } finally {
    if (before === undefined) delete process.env.OTEL_SERVICE_NAME;
    else process.env.OTEL_SERVICE_NAME = before;
  }
});

test("an export to an unreachable collector never throws: the flush reports it", async () => {
  const telemetry = await createTelemetry({
    serviceName: "dark",
    environment: "test",
    console: false,
    exporter: {
      endpoint: "http://collector.invalid",
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    },
  });
  try {
    trace.getTracer("t");
    telemetry.tracerProvider.getTracer("t").startSpan("lost").end();
    telemetry.logger.info("lost");
    const report = await scheduleFlush({ waitUntil: () => {} }, telemetry, { timeoutMillis: 2000 });
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.signal === "traces"));
  } finally {
    await telemetry.shutdown({ timeoutMillis: 500 });
  }
});

test("scheduleFlush takes setup's promise, and a rejected one reports instead of throwing", async () => {
  const report = await scheduleFlush({ waitUntil: () => {} }, Promise.reject(new Error("no telemetry")));
  assert.equal(report.ok, false);
  assert.equal(report.errors[0]?.signal, "lifecycle");
  const throwingCtx = {
    waitUntil: () => {
      throw new Error("outside an invocation");
    },
  };
  const telemetry = await createTelemetry({
    serviceName: "f",
    environment: "test",
    hermetic: true,
    console: false,
  });
  assert.equal((await scheduleFlush(throwingCtx, telemetry)).ok, true);
  await telemetry.shutdown();
});
