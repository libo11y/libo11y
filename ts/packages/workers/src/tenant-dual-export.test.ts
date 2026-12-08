import assert from "node:assert/strict";
import { test } from "node:test";
import { captureContext, startLinkedSpan } from "@libo11y/core";
import { startOtlpSink } from "@libo11y/test";
import { context, propagation } from "@opentelemetry/api";
import {
  attachQueueCarrier,
  createTelemetry,
  currentTenant,
  extractQueueCarrier,
  instrument,
  instrumentFetch,
  instrumentServe,
  METRIC_EXPORT_FAILURES,
  O11yError,
  scheduleFlush,
  setup,
  traceDurableObjectMethod,
  traceDurableObjectStub,
  withTenant,
} from "./index.ts";

type Json = Record<string, unknown>;

function flat(requests: readonly unknown[], resource: string, scope: string, items: string): Json[] {
  return (requests as Json[]).flatMap((req) =>
    ((req[resource] ?? []) as Json[]).flatMap((r) =>
      ((r[scope] ?? []) as Json[]).flatMap((s) => (s[items] ?? []) as Json[]),
    ),
  );
}

function attrs(item: Json): Record<string, unknown> {
  const list = (item.attributes ?? []) as { key: string; value: Json }[];
  return Object.fromEntries(list.map((a) => [a.key, Object.values(a.value)[0]]));
}

function resourcesOf(requests: readonly unknown[], resource: string): Record<string, unknown>[] {
  return (requests as Json[]).flatMap((req) =>
    ((req[resource] ?? []) as Json[]).map((r) => attrs((r.resource ?? {}) as Json)),
  );
}

function numberVal(dp: Json | undefined): number {
  const raw = dp?.asInt ?? dp?.asDouble;
  return Number(raw);
}

test("delta temporality option strips service.instance.id and isolate IDs from metrics only, keeping them on spans and logs", async () => {
  const sink = await startOtlpSink();
  const telemetry = await createTelemetry({
    serviceName: "delta-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    resourceAttributes: {
      "faas.instance": "iso-123",
      "cloudflare.isolate.id": "cf-iso-456",
    },
    env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: sink.url,
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      // Explicit exporter.temporalityPreference: "delta" must beat env's cumulative.
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "cumulative",
    },
    exporter: {
      temporalityPreference: "delta",
    },
  });
  try {
    const counter = telemetry.meterProvider.getMeter("app").createCounter("app.events");
    telemetry.tracerProvider.getTracer("app").startSpan("delta.span").end();
    telemetry.logger.info("delta log");
    counter.add(2);
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    counter.add(3);
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const metricResources = resourcesOf(sink.metrics(), "resourceMetrics");
    assert.ok(metricResources.length >= 2);
    for (const r of metricResources) {
      assert.equal(r["service.name"], "delta-worker");
      assert.equal(r["service.instance.id"], undefined, "delta metrics must omit service.instance.id");
      assert.equal(r["faas.instance"], undefined, "delta metrics must omit faas.instance");
      assert.equal(r["cloudflare.isolate.id"], undefined, "delta metrics must omit *.isolate.id");
    }

    const spanResources = resourcesOf(sink.traces(), "resourceSpans");
    const logResources = resourcesOf(sink.logs(), "resourceLogs");
    assert.match(String(spanResources[0]?.["service.instance.id"]), /^[0-9a-f-]{36}$/);
    assert.match(String(logResources[0]?.["service.instance.id"]), /^[0-9a-f-]{36}$/);

    const eventMetrics = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
      (m) => m.name === "app.events",
    );
    assert.equal(eventMetrics.length, 2);
    // OTLP aggregationTemporality: 1 = DELTA, 2 = CUMULATIVE.
    const firstSum = eventMetrics[0]?.sum as Json | undefined;
    const secondSum = eventMetrics[1]?.sum as Json | undefined;
    assert.equal(firstSum?.aggregationTemporality, 1);
    assert.equal(secondSum?.aggregationTemporality, 1);
    const firstVal = numberVal((firstSum?.dataPoints as Json[] | undefined)?.[0]);
    const secondVal = numberVal((secondSum?.dataPoints as Json[] | undefined)?.[0]);
    assert.equal(firstVal, 2);
    assert.equal(secondVal, 3);
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("dual export sends cumulative with instance id to primary and delta without instance id to additional exporter, with logs and traces to both", async () => {
  const legacySink = await startOtlpSink();
  const gatewaySink = await startOtlpSink();
  const gatewaySeenHeaders: Record<string, string>[] = [];

  const telemetry = await createTelemetry({
    serviceName: "dual-worker",
    environment: "staging",
    console: false,
    startupSummary: false,
    env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: legacySink.url,
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_HEADERS: "x-legacy-secret=old-token",
    },
    exporter: {
      name: "legacy",
      temporalityPreference: "cumulative",
    },
    additionalExporters: [
      {
        name: "gateway",
        endpoint: gatewaySink.url,
        headers: { "x-gateway": "v2" },
        temporalityPreference: "delta",
        fetch: (req) => {
          gatewaySeenHeaders.push(Object.fromEntries(req.headers.entries()));
          return fetch(req);
        },
      },
    ],
  });

  try {
    const counter = telemetry.meterProvider.getMeter("app").createCounter("dual.requests");
    telemetry.tracerProvider.getTracer("app").startSpan("dual.op").end();
    telemetry.logger.info("dual log");
    counter.add(2);
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    counter.add(3);
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    // Both sinks received spans and logs.
    assert.equal(flat(legacySink.traces(), "resourceSpans", "scopeSpans", "spans").length, 1);
    assert.equal(flat(gatewaySink.traces(), "resourceSpans", "scopeSpans", "spans").length, 1);
    assert.equal(flat(legacySink.logs(), "resourceLogs", "scopeLogs", "logRecords").length, 1);
    assert.equal(flat(gatewaySink.logs(), "resourceLogs", "scopeLogs", "logRecords").length, 1);

    // Additional exporter must NOT inherit primary's env headers.
    assert.ok(gatewaySeenHeaders.length >= 3);
    for (const h of gatewaySeenHeaders) {
      assert.equal(h["x-gateway"], "v2");
      assert.equal(h["x-legacy-secret"], undefined, "additional exporter must not leak primary env headers");
    }

    // Legacy sink: cumulative (2, then 5) WITH service.instance.id.
    const legacyResources = resourcesOf(legacySink.metrics(), "resourceMetrics");
    assert.match(String(legacyResources[0]?.["service.instance.id"]), /^[0-9a-f-]{36}$/);
    const legacyPoints = flat(legacySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")
      .filter((m) => m.name === "dual.requests")
      .map((m) => ({
        temp: (m.sum as Json).aggregationTemporality,
        val: numberVal(((m.sum as Json).dataPoints as Json[])[0]),
      }));
    assert.deepEqual(legacyPoints, [
      { temp: 2, val: 2 },
      { temp: 2, val: 5 },
    ]);

    // Gateway sink: delta (2, then 3) WITHOUT service.instance.id.
    const gatewayResources = resourcesOf(gatewaySink.metrics(), "resourceMetrics");
    for (const r of gatewayResources) {
      assert.equal(r["service.instance.id"], undefined);
    }
    const gatewayPoints = flat(gatewaySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")
      .filter((m) => m.name === "dual.requests")
      .map((m) => ({
        temp: (m.sum as Json).aggregationTemporality,
        val: numberVal(((m.sum as Json).dataPoints as Json[])[0]),
      }));
    assert.deepEqual(gatewayPoints, [
      { temp: 1, val: 2 },
      { temp: 1, val: 3 },
    ]);
  } finally {
    await telemetry.shutdown();
    await legacySink.close();
    await gatewaySink.close();
  }
});

test("dual export failure isolation: one failing exporter never blocks or drops the other", async () => {
  const healthySink = await startOtlpSink();
  const telemetry = await createTelemetry({
    serviceName: "iso-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    env: { OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" },
    exporter: {
      name: "broken",
      endpoint: "http://broken.internal",
      // Non-retryable 400 fails immediately on every signal.
      fetch: async () => new Response("bad", { status: 400 }),
    },
    additionalExporters: [
      {
        name: "healthy",
        endpoint: healthySink.url,
        temporalityPreference: "delta",
      },
    ],
  });
  try {
    telemetry.tracerProvider.getTracer("app").startSpan("surviving.span").end();
    telemetry.logger.info("surviving log");
    telemetry.meterProvider.getMeter("app").createCounter("surviving.counter").add(7);

    const report = await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });
    assert.equal(report.ok, false, "report surfaces the broken exporter's failure");

    assert.equal(
      flat(healthySink.traces(), "resourceSpans", "scopeSpans", "spans")[0]?.name,
      "surviving.span",
    );
    assert.equal(
      (flat(healthySink.logs(), "resourceLogs", "scopeLogs", "logRecords")[0]?.body as Json)?.stringValue,
      "surviving log",
    );
    const healthyCounter = flat(healthySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").find(
      (m) => m.name === "surviving.counter",
    );
    assert.equal(numberVal(((healthyCounter?.sum as Json)?.dataPoints as Json[])?.[0]), 7);
  } finally {
    await telemetry.shutdown();
    await healthySink.close();
  }
});

test("delta export retries transiently with identical payload bytes and counts final failures in o11y.export.failures without tenant", async () => {
  const sink = await startOtlpSink();
  const seenPayloads: Uint8Array[] = [];
  let mode: "flapping" | "always-fail" | "ok" = "flapping";
  let metricAttempts = 0;

  const telemetry = await setup({
    serviceName: "retry-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    tenantAttribute: "teeming.tenant",
    env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: sink.url,
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    },
    exporter: {
      name: "gateway",
      temporalityPreference: "delta",
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/v1/metrics") {
          const bytes = new Uint8Array(await req.clone().arrayBuffer());
          seenPayloads.push(bytes);
          metricAttempts++;
          if (mode === "flapping" && metricAttempts === 1) {
            return new Response("overloaded", { status: 503, headers: { "retry-after": "0" } });
          }
          if (mode === "flapping" && metricAttempts === 2) {
            throw new TypeError("transient network error");
          }
          if (mode === "always-fail") {
            return new Response("down", { status: 503, headers: { "retry-after": "0" } });
          }
        }
        return fetch(req);
      },
    },
  });

  try {
    const counter = telemetry.meterProvider.getMeter("app").createCounter("work.items");

    // 1. Transient 503 + network error -> succeeds on attempt 3 with exact same delta payload bytes.
    withTenant("org_retry", () => {
      counter.add(4);
    });
    const r1 = await scheduleFlush({ waitUntil() {} }, telemetry, {
      forceMetrics: true,
      timeoutMillis: 4000,
    });
    assert.equal(r1.ok, true);
    assert.equal(seenPayloads.length, 3, "should attempt 3 times (503, network error, 200)");
    assert.deepEqual(seenPayloads[1], seenPayloads[0], "retry #1 must send identical delta payload bytes");
    assert.deepEqual(seenPayloads[2], seenPayloads[0], "retry #2 must send identical delta payload bytes");

    // No final failures recorded on transient recovery.
    const failuresAfterRecovery = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
      (m) => m.name === METRIC_EXPORT_FAILURES,
    );
    assert.equal(failuresAfterRecovery.length, 0);

    // 2. Persistent 503 exhausts retries -> counts 1 final failure in o11y.export.failures (no tenant!).
    mode = "always-fail";
    await withTenant("org_retry", async () => {
      counter.add(9);
      const r2 = await scheduleFlush({ waitUntil() {} }, telemetry, {
        forceMetrics: true,
        timeoutMillis: 4000,
      });
      assert.equal(r2.ok, false);
    });

    // 3. On next healthy flush, o11y.export.failures exports to platform tenant (no teeming.tenant).
    mode = "ok";
    const r3 = await scheduleFlush({ waitUntil() {} }, telemetry, {
      forceMetrics: true,
      timeoutMillis: 4000,
    });
    assert.equal(r3.ok, true);

    const failureMetrics = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
      (m) => m.name === METRIC_EXPORT_FAILURES,
    );
    assert.equal(failureMetrics.length, 1);
    const failureSum = failureMetrics[0]?.sum as Json | undefined;
    const dp = (failureSum?.dataPoints as Json[] | undefined)?.[0] as Json;
    assert.equal(Number(dp.asInt), 1);
    const dpAttrs = attrs(dp);
    assert.equal(dpAttrs["o11y.signal"], "metrics");
    assert.equal(dpAttrs["o11y.exporter"], "gateway");
    assert.equal(dpAttrs["error.type"], "503");
    assert.equal(dpAttrs["teeming.tenant"], undefined, "self-metric must carry no tenant attribute");
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("instrument() strips inbound tenant baggage on public fetch by default (including serve: false) and keeps it when trustBoundary is internal", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "edge-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    tenantAttribute: "teeming.tenant",
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.url, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" },
  });

  try {
    let publicServeHeader: string | null = null;
    let publicServeTenant: string | undefined;
    let publicOtherBaggage: string | undefined;

    const publicWorker = instrument(
      {
        async fetch(request: Request) {
          publicServeHeader = request.headers.get("baggage");
          publicServeTenant = currentTenant();
          publicOtherBaggage = propagation.getBaggage(context.active())?.getEntry("other")?.value;
          telemetry.logger.info("public fetch log");
          return new Response("ok");
        },
      },
      { telemetry: () => telemetry },
    );

    let serveFalseHeader: string | null = null;
    const publicServeFalseWorker = instrument(
      {
        async fetch(request: Request) {
          serveFalseHeader = request.headers.get("baggage");
          return new Response("ok");
        },
      },
      { telemetry: () => telemetry, serve: false },
    );

    let internalTenant: string | undefined;
    const internalWorker = instrument(
      {
        async fetch() {
          internalTenant = currentTenant();
          telemetry.logger.info("internal fetch log");
          return new Response("ok");
        },
      },
      { telemetry: () => telemetry, trustBoundary: "internal" },
    );

    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
    const spoofedHeaders = { baggage: "teeming.tenant=org_evil, other=ok" };

    await publicWorker.fetch(new Request("https://public.test/a", { headers: spoofedHeaders }), {}, ctx);
    await publicServeFalseWorker.fetch(
      new Request("https://public.test/b", { headers: spoofedHeaders }),
      {},
      ctx,
    );
    await internalWorker.fetch(
      new Request("https://internal.test/c", { headers: { baggage: "teeming.tenant=org_trusted" } }),
      {},
      ctx,
    );
    await Promise.all(waits);

    assert.equal(publicServeHeader, "other=ok");
    assert.equal(publicServeTenant, undefined);
    assert.equal(publicOtherBaggage, "ok");
    assert.equal(serveFalseHeader, "other=ok", "serve: false public worker must also strip tenant baggage");
    assert.equal(internalTenant, "org_trusted");

    const logs = flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const pubLog = logs.find((l) => (l.body as Json)?.stringValue === "public fetch log");
    const intLog = logs.find((l) => (l.body as Json)?.stringValue === "internal fetch log");
    assert.equal(attrs(pubLog as Json)["teeming.tenant"], undefined);
    assert.equal(attrs(intLog as Json)["teeming.tenant"], "org_trusted");
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("tenant baggage travels across service binding fetch, Durable Object stub.fetch, and queue carrier handoff", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "caller-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    tenantAttribute: "teeming.tenant",
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.url, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" },
  });

  try {
    // 1. Downstream Worker via service binding (internal trust boundary).
    const downstreamWorker = instrument(
      {
        async fetch() {
          telemetry.logger.info("service binding handled");
          return new Response("svc-ok");
        },
      },
      { telemetry: () => telemetry, trustBoundary: "internal" },
    );
    const serviceBindingFetch = instrumentFetch(
      ((input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        return downstreamWorker.fetch(req, {}, { waitUntil() {} });
      }) as typeof fetch,
      { telemetry },
    );

    // 2. Durable Object stub.fetch -> DO instrumentServe -> DO method.
    const doServe = instrumentServe(
      traceDurableObjectMethod(
        "Workspace",
        "sync",
        async () => {
          telemetry.logger.info("do handled");
          return new Response("do-ok");
        },
        { telemetry },
      ),
      { telemetry, route: () => "/do/sync" },
    );
    const stub = traceDurableObjectStub(
      "Workspace",
      { fetch: (req: Request) => doServe(req) },
      { telemetry },
    );

    // 3. Queue producer -> consumer via detached Carrier.
    let queuedPayload: Record<string, unknown> = {};

    await withTenant("org_chain", async () => {
      await telemetry.tracerProvider.getTracer("app").startActiveSpan("root.req", async (span) => {
        await serviceBindingFetch("http://downstream.internal/work");
        await stub.fetch(new Request("http://do.internal/do/sync"));
        queuedPayload = attachQueueCarrier({ event: "created" }, captureContext(telemetry));
        span.end();
      });
    });

    const extracted = extractQueueCarrier(queuedPayload);
    assert.ok(extracted);
    const { context: consumerCtx, span: consumerSpan } = startLinkedSpan(telemetry, extracted, "queue.item");
    context.with(consumerCtx, () => {
      telemetry.logger.info("queue handled");
    });
    consumerSpan.end();

    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const logs = flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    for (const body of ["service binding handled", "do handled", "queue handled"]) {
      const rec = logs.find((l) => (l.body as Json)?.stringValue === body);
      assert.ok(rec, `missing log ${body}`);
      assert.equal(attrs(rec)["teeming.tenant"], "org_chain", `${body} must inherit tenant`);
    }

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    for (const name of ["root.req", "Workspace/fetch", "Workspace/sync", "queue.item"]) {
      const s = spans.find((sp) => sp.name === name);
      assert.ok(s, `missing span ${name}`);
      assert.equal(attrs(s)["teeming.tenant"], "org_chain", `${name} span must inherit tenant`);
    }
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("invalid temporalityPreference or additionalExporter protocol rejects with typed O11yError", async () => {
  await assert.rejects(
    () =>
      createTelemetry({
        serviceName: "bad",
        environment: "test",
        console: false,
        exporter: { temporalityPreference: "bogus" as never },
      }),
    (err: unknown) => err instanceof O11yError && err.code === "INVALID_OPTION",
  );
  await assert.rejects(
    () =>
      createTelemetry({
        serviceName: "bad",
        environment: "test",
        console: false,
        additionalExporters: [{ endpoint: "http://gw:4318", protocol: "grpc" as never }],
      }),
    (err: unknown) => err instanceof O11yError && err.code === "UNSUPPORTED_PROTOCOL",
  );
});
