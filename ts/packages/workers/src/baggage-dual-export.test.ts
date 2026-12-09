import assert from "node:assert/strict";
import { test } from "node:test";
import { captureContext, startLinkedSpan } from "@libo11y/core";
import { startOtlpSink } from "@libo11y/test";
import { context, propagation, ROOT_CONTEXT } from "@opentelemetry/api";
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
  traceDurableObjectMethods,
  traceDurableObjectStub,
  traceRpcMethods,
  traceServiceBinding,
  withTenant,
} from "./index.ts";

type Json = Record<string, unknown>;

const TENANT = "app.tenant";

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

test("temporalityPreference delta follows the OTel spec: Counter, ObservableCounter and Histogram DELTA, UpDownCounters CUMULATIVE, and service.instance.id kept on every signal", async () => {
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
    const meter = telemetry.meterProvider.getMeter("app");
    const counter = meter.createCounter("app.events");
    const udc = meter.createUpDownCounter("app.inflight");
    const hist = meter.createHistogram("app.latency");
    let observed = 0;
    meter.createObservableCounter("app.observed").addCallback((r) => {
      observed += 10;
      r.observe(observed);
    });
    meter.createObservableUpDownCounter("app.observed_level").addCallback((r) => r.observe(7));
    telemetry.tracerProvider.getTracer("app").startSpan("delta.span").end();
    telemetry.logger.info("delta log");
    counter.add(2);
    udc.add(5);
    hist.record(1);
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    counter.add(3);
    udc.add(-1);
    hist.record(2);
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    // The resource is the same on every signal: per-instance identity is never removed.
    const resources = [
      ...resourcesOf(sink.metrics(), "resourceMetrics"),
      ...resourcesOf(sink.traces(), "resourceSpans"),
      ...resourcesOf(sink.logs(), "resourceLogs"),
    ];
    assert.ok(resourcesOf(sink.metrics(), "resourceMetrics").length >= 2);
    const instanceId = resources[0]?.["service.instance.id"];
    assert.match(String(instanceId), /^[0-9a-f-]{36}$/);
    for (const r of resources) {
      assert.equal(r["service.name"], "delta-worker");
      assert.equal(r["service.instance.id"], instanceId, "service.instance.id stays on every signal");
      assert.equal(r["faas.instance"], "iso-123");
      assert.equal(r["cloudflare.isolate.id"], "cf-iso-456");
    }

    const metrics = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");
    const series = (name: string) =>
      metrics
        .filter((m) => m.name === name)
        .map((m) => {
          const data = (m.sum ?? m.histogram) as Json;
          const dp = (data.dataPoints as Json[])[0];
          return {
            temp: data.aggregationTemporality,
            val: m.histogram === undefined ? numberVal(dp) : Number(dp?.count),
          };
        });
    // OTLP aggregationTemporality: 1 = DELTA, 2 = CUMULATIVE.
    assert.deepEqual(series("app.events"), [
      { temp: 1, val: 2 },
      { temp: 1, val: 3 },
    ]);
    assert.deepEqual(series("app.latency"), [
      { temp: 1, val: 1 },
      { temp: 1, val: 1 },
    ]);
    assert.deepEqual(series("app.observed"), [
      { temp: 1, val: 10 },
      { temp: 1, val: 10 },
    ]);
    assert.deepEqual(series("app.inflight"), [
      { temp: 2, val: 5 },
      { temp: 2, val: 4 },
    ]);
    assert.deepEqual(series("app.observed_level"), [
      { temp: 2, val: 7 },
      { temp: 2, val: 7 },
    ]);
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("dual export sends cumulative to the primary and delta to the additional exporter, both with service.instance.id, and logs and traces to both", async () => {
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

    // Gateway sink: delta (2, then 3) with the same service.instance.id as the primary.
    const gatewayResources = resourcesOf(gatewaySink.metrics(), "resourceMetrics");
    assert.ok(gatewayResources.length > 0);
    for (const r of gatewayResources) {
      assert.equal(r["service.instance.id"], legacyResources[0]?.["service.instance.id"]);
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

test("delta export retries transiently with identical payload bytes and counts final failures in o11y.export.failures without baggage attributes", async () => {
  const sink = await startOtlpSink();
  const seenPayloads: Uint8Array[] = [];
  let mode: "flapping" | "always-fail" | "ok" = "flapping";
  let metricAttempts = 0;

  const telemetry = await setup({
    serviceName: "retry-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    baggageAttributes: [TENANT],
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
    withTenant(TENANT, "org_retry", () => {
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
    await withTenant(TENANT, "org_retry", async () => {
      counter.add(9);
      const r2 = await scheduleFlush({ waitUntil() {} }, telemetry, {
        forceMetrics: true,
        timeoutMillis: 4000,
      });
      assert.equal(r2.ok, false);
    });

    // 3. On next healthy flush, o11y.export.failures exports to platform tenant (no app.tenant).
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
    assert.equal(dpAttrs["app.tenant"], undefined, "self-metric must carry no baggage attribute");
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("instrument() strips allowlisted inbound baggage on public fetch by default (including serve: false), keeps other entries, and keeps it when trustBoundary is internal", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "edge-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    baggageAttributes: [TENANT],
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
          publicServeTenant = currentTenant(TENANT);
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
          internalTenant = currentTenant(TENANT);
          telemetry.logger.info("internal fetch log");
          return new Response("ok");
        },
      },
      { telemetry: () => telemetry, trustBoundary: "internal" },
    );

    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
    const spoofedHeaders = { baggage: "app.tenant=org_evil, other=ok" };

    await publicWorker.fetch(new Request("https://public.test/a", { headers: spoofedHeaders }), {}, ctx);
    await publicServeFalseWorker.fetch(
      new Request("https://public.test/b", { headers: spoofedHeaders }),
      {},
      ctx,
    );
    await internalWorker.fetch(
      new Request("https://internal.test/c", { headers: { baggage: "app.tenant=org_trusted" } }),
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
    assert.equal(attrs(pubLog as Json)["app.tenant"], undefined);
    assert.equal(attrs(intLog as Json)["app.tenant"], "org_trusted");
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("allowlisted baggage travels across service binding fetch, Durable Object stub.fetch, and queue carrier handoff", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "caller-worker",
    environment: "test",
    console: false,
    startupSummary: false,
    baggageAttributes: [TENANT],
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
    const serviceBindingFetch = instrumentFetch(((input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      return downstreamWorker.fetch(req, {}, { waitUntil() {} });
    }) as typeof fetch);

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
      { telemetry, route: () => "/do/sync", trustBoundary: "internal" },
    );
    const stub = traceDurableObjectStub("Workspace", { fetch: (req: Request) => doServe(req) });

    // 3. Queue producer -> consumer via detached Carrier.
    let queuedPayload: Record<string, unknown> = {};

    await withTenant(TENANT, "org_chain", async () => {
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
      assert.equal(attrs(rec)["app.tenant"], "org_chain", `${body} must inherit tenant`);
    }

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    for (const name of ["root.req", "Workspace/fetch", "Workspace/sync", "queue.item"]) {
      const s = spans.find((sp) => sp.name === name);
      assert.ok(s, `missing span ${name}`);
      assert.equal(attrs(s)["app.tenant"], "org_chain", `${name} span must inherit tenant`);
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

test("a hanging additional exporter never starves the primary exporter on any signal under a tight deadline", async () => {
  const legacySink = await startOtlpSink();
  let extraAborts = 0;
  const telemetry = await createTelemetry({
    serviceName: "b1-hang",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: {
      name: "legacy",
      endpoint: legacySink.url,
      protocol: "http/json",
      temporalityPreference: "cumulative",
    },
    additionalExporters: [
      {
        name: "hanging-gateway",
        endpoint: "http://hanging.internal",
        protocol: "http/json",
        temporalityPreference: "delta",
        fetch: (req) =>
          new Promise<Response>(() => {
            req.signal.addEventListener("abort", () => {
              extraAborts++;
            });
          }),
      },
    ],
  });

  try {
    await withTenant(TENANT, "org_prod", async () => {
      telemetry.tracerProvider.getTracer("app").startActiveSpan("prod.op", (s) => {
        telemetry.logger.info("prod log");
        telemetry.meterProvider.getMeter("app").createCounter("prod.hits").add(1);
        s.end();
      });
    });

    const started = Date.now();
    const report = await telemetry.forceFlush({ timeoutMillis: 400 });
    const elapsed = Date.now() - started;

    assert.equal(report.ok, false, "hanging extra exporter must be reported");
    assert.ok(elapsed < 1200, `flush took ${elapsed}ms, exceeded bounded deadline`);

    const legacySpans = flat(legacySink.traces(), "resourceSpans", "scopeSpans", "spans");
    const legacyLogs = flat(legacySink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const legacyMetrics = flat(legacySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");

    assert.ok(
      legacySpans.some((s) => s.name === "prod.op"),
      "primary exporter must receive traces despite hanging extra exporter",
    );
    assert.ok(
      legacyLogs.some((l) => (l.body as Json)?.stringValue === "prod log"),
      "primary exporter must receive logs despite hanging extra exporter",
    );
    assert.ok(
      legacyMetrics.some((m) => m.name === "prod.hits"),
      "primary exporter must receive metrics despite hanging extra exporter",
    );
    assert.ok(extraAborts >= 3, `expected hanging extra fetches to be aborted, got ${extraAborts}`);
  } finally {
    await telemetry.shutdown({ timeoutMillis: 200 });
    await legacySink.close();
  }
});

test("a 503-retrying additional exporter never blocks or starves the primary exporter", async () => {
  const legacySink = await startOtlpSink();
  let extraAttempts = 0;
  const telemetry = await createTelemetry({
    serviceName: "b1-503",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: {
      name: "legacy",
      endpoint: legacySink.url,
      protocol: "http/json",
      temporalityPreference: "cumulative",
      // Simulate realistic legacy latency while extra retries 503s.
      fetch: async (req) => {
        await new Promise((r) => setTimeout(r, 40));
        return fetch(req);
      },
    },
    additionalExporters: [
      {
        name: "retrying-gateway",
        endpoint: "http://retrying.internal",
        protocol: "http/json",
        temporalityPreference: "delta",
        fetch: async () => {
          extraAttempts++;
          return new Response("unavailable", { status: 503 });
        },
      },
    ],
  });

  try {
    await withTenant(TENANT, "org_prod", async () => {
      telemetry.tracerProvider.getTracer("app").startActiveSpan("prod.retry.op", (s) => {
        telemetry.logger.info("prod retry log");
        telemetry.meterProvider.getMeter("app").createCounter("prod.retry.hits").add(1);
        s.end();
      });
    });

    const report = await scheduleFlush({ waitUntil() {} }, telemetry, {
      forceMetrics: true,
      timeoutMillis: 450,
    });
    assert.equal(report.ok, false, "503-failing extra exporter must report failure");

    const legacySpans = flat(legacySink.traces(), "resourceSpans", "scopeSpans", "spans");
    const legacyLogs = flat(legacySink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const legacyMetrics = flat(legacySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");

    assert.ok(
      legacySpans.some((s) => s.name === "prod.retry.op"),
      "primary received traces",
    );
    assert.ok(
      legacyLogs.some((l) => (l.body as Json)?.stringValue === "prod retry log"),
      "primary received logs",
    );
    assert.ok(
      legacyMetrics.some((m) => m.name === "prod.retry.hits"),
      "primary received metrics",
    );
    assert.ok(extraAttempts >= 6, `expected retries across signals, got ${extraAttempts} attempts`);
  } finally {
    await telemetry.shutdown();
    await legacySink.close();
  }
});

test("a fast-failing additional metric reader never short-circuits a slower healthy primary metric reader", async () => {
  const legacySink = await startOtlpSink();
  const telemetry = await createTelemetry({
    serviceName: "b1-fast-fail",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    exporter: {
      name: "legacy",
      endpoint: legacySink.url,
      protocol: "http/json",
      temporalityPreference: "cumulative",
      fetch: async (req) => {
        await new Promise((r) => setTimeout(r, 80));
        return fetch(req);
      },
    },
    additionalExporters: [
      {
        name: "fast-fail-gateway",
        endpoint: "http://fastfail.internal",
        protocol: "http/json",
        temporalityPreference: "delta",
        fetch: async () => new Response("bad request", { status: 400 }),
      },
    ],
  });

  try {
    telemetry.meterProvider.getMeter("app").createCounter("slow.primary.counter").add(1);
    const report = await scheduleFlush({ waitUntil() {} }, telemetry, {
      forceMetrics: true,
      timeoutMillis: 1000,
    });
    assert.equal(report.ok, false);
    const legacyMetrics = flat(legacySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");
    assert.ok(
      legacyMetrics.some((m) => m.name === "slow.primary.counter"),
      "primary metric reader must finish even when sibling rejects immediately",
    );
  } finally {
    await telemetry.shutdown();
    await legacySink.close();
  }
});

test("opt-in Durable Object RPC propagation carries W3C trace context and baggage in a plain trailing argument, and default args stay byte-identical", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "do-rpc-tenant",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: { endpoint: sink.url, protocol: "http/json" },
  });

  try {
    // Default (propagateRpcContext omitted) is byte-identical to main for RPC arguments:
    // rest params, default params (a, limit = 50), and arguments.length are untouched.
    let defaultRestArgs: unknown[] = [];
    let defaultLimit: unknown;
    let defaultExtraCount = -1;
    const rawUnwrapped = {
      async rest(...args: unknown[]): Promise<void> {
        defaultRestArgs = args;
      },
      async withDefault(a: string, limit = 50, ...extra: unknown[]): Promise<number> {
        defaultLimit = limit;
        defaultExtraCount = extra.length;
        return a.length + limit;
      },
    };
    const defaultStub = traceDurableObjectStub("ChannelObject", rawUnwrapped, { telemetry });
    await withTenant(TENANT, "org_rpc", async () => {
      await defaultStub.rest("x", "y");
      const sum = await defaultStub.withDefault("abc");
      assert.equal(sum, 53);
    });
    assert.deepEqual(defaultRestArgs, ["x", "y"]);
    assert.equal(defaultLimit, 50);
    assert.equal(defaultExtraCount, 0);

    // Opt-in propagation: the callee removes the trailing context argument and extracts it.
    let seenArgs: unknown[] = [];
    let seenTenantInDo: string | undefined;
    const doMethods = traceDurableObjectMethods(
      "ChannelObject",
      {
        async postMessage(...args: unknown[]): Promise<string> {
          seenArgs = args;
          seenTenantInDo = currentTenant(TENANT);
          telemetry.logger.info("do rpc handled");
          telemetry.meterProvider.getMeter("do").createCounter("do.rpc.calls").add(1);
          return `posted:${String(args[0])}`;
        },
        async deleteMessage(
          ...args: unknown[]
        ): Promise<{ readonly args: unknown[]; readonly tenant: string | undefined }> {
          return { args, tenant: currentTenant(TENANT) };
        },
      },
      { telemetry, acceptRpcCarrier: true },
    );

    // An object that is not exactly a context argument is user data and stays in args.
    const lookalike = { __libo11y_rpc_carrier_v1: true, carrier: { baggage: "app.tenant=org_other" } };
    await context.with(ROOT_CONTEXT, () => doMethods.postMessage("payload", lookalike));
    assert.deepEqual(seenArgs, ["payload", lookalike], "a non-context object must stay in args untouched");
    assert.equal(seenTenantInDo, undefined);

    // The caller appends one plain object: the propagator's fields, and nothing else.
    let capturedArg: unknown;
    const captureStub = traceDurableObjectStub(
      "ChannelObject",
      {
        async postMessage(...args: unknown[]): Promise<void> {
          capturedArg = args[args.length - 1];
        },
      },
      { telemetry, propagateRpcContext: true },
    );
    await withTenant(TENANT, "org_rpc", () =>
      telemetry.tracerProvider.getTracer("app").startActiveSpan("capture", async (span) => {
        await captureStub.postMessage("capture");
        span.end();
      }),
    );
    const captured = capturedArg as Record<string, Record<string, string>>;
    assert.deepEqual(Object.keys(captured), ["__libo11y_rpc_context_v1"]);
    const capturedCarrier = captured.__libo11y_rpc_context_v1 ?? {};
    assert.deepEqual(Object.keys(capturedCarrier).sort(), ["baggage", "traceparent"]);
    assert.match(capturedCarrier.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.equal(capturedCarrier.baggage, "app.tenant=org_rpc");
    assert.deepEqual(structuredClone(capturedArg), capturedArg);

    // Default acceptRpcCarrier (false) never removes a context argument.
    let optOutArgs: unknown[] = [];
    let optOutTenant: string | undefined;
    const optOutMethods = traceDurableObjectMethods("ChannelObject", {
      async ping(...args: unknown[]): Promise<void> {
        optOutArgs = args;
        optOutTenant = currentTenant(TENANT);
      },
    });

    // Simulate Cloudflare RPC boundary: structured clone args and run in ROOT_CONTEXT (no shared ALS).
    const rpcBoundary = {
      postMessage(...args: unknown[]): Promise<string> {
        const cloned = structuredClone(args);
        return context.with(ROOT_CONTEXT, () => doMethods.postMessage(...cloned));
      },
      ping(...args: unknown[]): Promise<void> {
        const cloned = structuredClone(args);
        return context.with(ROOT_CONTEXT, () => optOutMethods.ping(...cloned));
      },
    };
    const stub = traceDurableObjectStub("ChannelObject", rpcBoundary, {
      telemetry,
      propagateRpcContext: true,
    });

    let result = "";
    await withTenant(TENANT, "org_rpc", async () => {
      await telemetry.tracerProvider.getTracer("app").startActiveSpan("api.handler", async (span) => {
        result = await stub.postMessage("hello");
        await stub.ping("ok");
        span.end();
      });
    });

    assert.equal(result, "posted:hello");
    assert.deepEqual(seenArgs, ["hello"], "DO method must not receive the context argument");
    assert.equal(seenTenantInDo, "org_rpc", "DO RPC method must inherit caller tenant");
    assert.equal(optOutTenant, undefined, "callee without acceptRpcCarrier must not extract the argument");
    assert.equal(optOutArgs.length, 2, "callee without acceptRpcCarrier leaves args untouched");

    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const apiSpan = spans.find((s) => s.name === "api.handler");
    const clientSpan = spans.find(
      (s) => s.name === "ChannelObject/postMessage" && s.kind === 3 && s.parentSpanId === apiSpan?.spanId,
    );
    const serverSpan = spans.find(
      (s) => s.name === "ChannelObject/postMessage" && s.kind === 2 && s.parentSpanId === clientSpan?.spanId,
    );
    assert.ok(clientSpan, "missing DO RPC client span");
    assert.ok(serverSpan, "missing DO RPC server span");
    assert.equal(serverSpan.traceId, clientSpan.traceId, "DO RPC server span must join caller trace");
    assert.equal(serverSpan.parentSpanId, clientSpan.spanId);
    assert.equal(attrs(clientSpan)["app.tenant"], "org_rpc");
    assert.equal(attrs(serverSpan)["app.tenant"], "org_rpc");

    const logs = flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const doLog = logs.find(
      (l) => (l.body as Json)?.stringValue === "do rpc handled" && l.spanId === serverSpan.spanId,
    );
    assert.equal(attrs(doLog as Json)["app.tenant"], "org_rpc");

    const doMetric = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").find(
      (m) => m.name === "do.rpc.calls",
    );
    const dps = ((doMetric?.sum as Json)?.dataPoints ?? []) as Json[];
    assert.ok(dps.some((dp) => attrs(dp)["app.tenant"] === "org_rpc"));
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("opt-in service-binding RPC propagation round-trips W3C context and never touches non-RPC methods (fetch, connect, queue, scheduled)", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "svc-rpc-tenant",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: { endpoint: sink.url, protocol: "http/json" },
  });

  try {
    let seenArgs: unknown[] = [];
    let seenTenantInSvc: string | undefined;
    const entrypoint = traceRpcMethods(
      "BillingWorker",
      {
        async charge(...args: unknown[]): Promise<number> {
          seenArgs = args;
          seenTenantInSvc = currentTenant(TENANT);
          telemetry.logger.info("svc rpc charged");
          return Number(args[0]) * 2;
        },
      },
      { telemetry, acceptRpcCarrier: true },
    );

    const nonRpcArgs: Record<string, unknown[]> = {};
    const bindingBoundary = {
      charge(...args: unknown[]): Promise<number> {
        const cloned = structuredClone(args);
        return context.with(ROOT_CONTEXT, () => entrypoint.charge(...cloned));
      },
      async fetch(...args: unknown[]): Promise<Response> {
        nonRpcArgs.fetch = args;
        return new Response("ok");
      },
      connect(...args: unknown[]): string {
        nonRpcArgs.connect = args;
        return "socket";
      },
      async queue(...args: unknown[]): Promise<void> {
        nonRpcArgs.queue = args;
      },
      async scheduled(...args: unknown[]): Promise<void> {
        nonRpcArgs.scheduled = args;
      },
    };
    const svc = traceServiceBinding("BillingWorker", bindingBoundary, {
      telemetry,
      propagateRpcContext: true,
    });

    const total = await withTenant(TENANT, "org_billing", async () => {
      return telemetry.tracerProvider.getTracer("app").startActiveSpan("checkout", async (span) => {
        try {
          await svc.fetch("https://billing.internal/health");
          svc.connect({ hostname: "db.internal", port: 5432 });
          await svc.queue({ queue: "q", messages: [] });
          await svc.scheduled({ cron: "* * * * *" });
          return await svc.charge(25);
        } finally {
          span.end();
        }
      });
    });

    assert.equal(total, 50);
    assert.deepEqual(seenArgs, [25]);
    assert.equal(seenTenantInSvc, "org_billing");
    assert.equal(nonRpcArgs.fetch?.length, 1, "fetch gets headers, never a trailing argument");
    const fetched = nonRpcArgs.fetch?.[0];
    assert.ok(fetched instanceof Request);
    assert.equal(fetched.headers.get("baggage"), "app.tenant=org_billing");
    assert.deepEqual(nonRpcArgs.connect, [{ hostname: "db.internal", port: 5432 }]);
    assert.deepEqual(nonRpcArgs.queue, [{ queue: "q", messages: [] }]);
    assert.deepEqual(nonRpcArgs.scheduled, [{ cron: "* * * * *" }]);

    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const clientSpan = spans.find((s) => s.name === "BillingWorker/charge" && s.kind === 3);
    const serverSpan = spans.find((s) => s.name === "BillingWorker/charge" && s.kind === 2);
    assert.ok(clientSpan && serverSpan);
    assert.equal(serverSpan.traceId, clientSpan.traceId);
    assert.equal(serverSpan.parentSpanId, clientSpan.spanId);
    assert.equal(attrs(clientSpan)["rpc.system.name"], "cloudflare_workers_rpc");
    assert.equal(attrs(serverSpan)["app.tenant"], "org_billing");
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("an UpDownCounter stays CUMULATIVE on a delta additional exporter, with service.instance.id, as the OTel spec requires", async () => {
  const cumulativeSink = await startOtlpSink();
  const deltaSink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "udc-delta-test",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: {
      name: "legacy",
      endpoint: cumulativeSink.url,
      protocol: "http/json",
      temporalityPreference: "cumulative",
    },
    additionalExporters: [
      {
        name: "gateway",
        endpoint: deltaSink.url,
        protocol: "http/json",
        temporalityPreference: "delta",
      },
    ],
  });

  try {
    const udc = telemetry.meterProvider.getMeter("app").createUpDownCounter("ws.active_connections");
    await withTenant(TENANT, "org_a", async () => {
      udc.add(5);
      udc.add(-2);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    await withTenant(TENANT, "org_a", async () => {
      udc.add(-1);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const deltaMetrics = flat(deltaSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
      (m) => m.name === "ws.active_connections",
    );
    assert.equal(deltaMetrics.length, 2, "expected two flushes for UpDownCounter");
    for (const m of deltaMetrics) {
      const sum = m.sum as Json;
      assert.equal(sum.aggregationTemporality, 2, "an UpDownCounter is CUMULATIVE under delta preference");
      assert.equal(sum.isMonotonic, false);
    }
    const deltaValues = deltaMetrics.map((m) => numberVal(((m.sum as Json).dataPoints as Json[])[0]));
    assert.deepEqual(deltaValues, [3, 2]);

    // The delta exporter's resource keeps service.instance.id.
    for (const req of deltaSink.metrics() as Json[]) {
      for (const rm of (req.resourceMetrics ?? []) as Json[]) {
        assert.match(String(attrs(rm.resource as Json)["service.instance.id"]), /^[0-9a-f-]{36}$/);
      }
    }

    // Cumulative sink receives cumulative running totals [3, 2] with service.instance.id.
    const cumMetrics = flat(cumulativeSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
      (m) => m.name === "ws.active_connections",
    );
    const cumValues = cumMetrics.map((m) => numberVal(((m.sum as Json).dataPoints as Json[])[0]));
    assert.equal((cumMetrics[0]?.sum as Json)?.aggregationTemporality, 2);
    assert.deepEqual(cumValues, [3, 2]);
  } finally {
    await telemetry.shutdown();
    await cumulativeSink.close();
    await deltaSink.close();
  }
});

test("OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE and temporalityPreference select the same per-instrument temporality, lowmemory included", async () => {
  type Case = {
    readonly label: string;
    readonly env?: string;
    readonly option?: "cumulative" | "delta" | "lowmemory";
    readonly expect: Readonly<Record<string, 1 | 2>>;
  };
  const DELTA = 1;
  const CUMULATIVE = 2;
  const cases: Case[] = [
    {
      label: "cumulative",
      expect: {
        counter: CUMULATIVE,
        ocounter: CUMULATIVE,
        hist: CUMULATIVE,
        udc: CUMULATIVE,
        oudc: CUMULATIVE,
      },
    },
    {
      label: "env delta",
      env: "delta",
      expect: { counter: DELTA, ocounter: DELTA, hist: DELTA, udc: CUMULATIVE, oudc: CUMULATIVE },
    },
    {
      label: "option delta",
      option: "delta",
      expect: { counter: DELTA, ocounter: DELTA, hist: DELTA, udc: CUMULATIVE, oudc: CUMULATIVE },
    },
    {
      label: "env lowmemory",
      env: "lowmemory",
      expect: { counter: DELTA, ocounter: CUMULATIVE, hist: DELTA, udc: CUMULATIVE, oudc: CUMULATIVE },
    },
    {
      label: "option lowmemory",
      option: "lowmemory",
      expect: { counter: DELTA, ocounter: CUMULATIVE, hist: DELTA, udc: CUMULATIVE, oudc: CUMULATIVE },
    },
  ];
  for (const c of cases) {
    const sink = await startOtlpSink();
    const telemetry = await createTelemetry({
      serviceName: "temporality",
      environment: "staging",
      console: false,
      startupSummary: false,
      metricsFlushIntervalMillis: 0,
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: sink.url,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        ...(c.env === undefined ? {} : { OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: c.env }),
      },
      ...(c.option === undefined ? {} : { exporter: { temporalityPreference: c.option } }),
    });
    try {
      const meter = telemetry.meterProvider.getMeter("app");
      meter.createCounter("t.counter").add(2);
      meter.createHistogram("t.hist").record(3);
      meter.createUpDownCounter("t.udc").add(4);
      meter.createObservableCounter("t.ocounter").addCallback((r) => r.observe(5));
      meter.createObservableUpDownCounter("t.oudc").addCallback((r) => r.observe(6));
      await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

      const metrics = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");
      const temporalityOf = (name: string): unknown => {
        const m = metrics.find((x) => x.name === name);
        return ((m?.sum ?? m?.histogram) as Json | undefined)?.aggregationTemporality;
      };
      for (const [key, want] of Object.entries(c.expect)) {
        assert.equal(temporalityOf(`t.${key}`), want, `${c.label}: t.${key}`);
      }
      for (const r of resourcesOf(sink.metrics(), "resourceMetrics")) {
        assert.match(
          String(r["service.instance.id"]),
          /^[0-9a-f-]{36}$/,
          `${c.label}: service.instance.id kept`,
        );
      }
    } finally {
      await telemetry.shutdown();
      await sink.close();
    }
  }
});

test("instrument() passes (request, env, ctx) to trustBoundary classifier and invokes it exactly once per request", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "classifier-once",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: { endpoint: sink.url, protocol: "http/json" },
  });

  try {
    interface TestEnv {
      readonly INTERNAL_HOP_SECRET: string;
    }
    let classifierCalls = 0;
    let seenEnvSecret: string | undefined;
    let seenCtx: unknown;
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        waits.push(p);
      },
    };

    const wrapped = instrument<TestEnv, { fetch(req: Request, env: TestEnv): Promise<Response> }>(
      {
        async fetch(req) {
          return Response.json({
            baggage: req.headers.get("baggage"),
            tenant: currentTenant(TENANT) ?? null,
          });
        },
      },
      {
        telemetry: () => telemetry,
        trustBoundary: (req, env, execCtx) => {
          classifierCalls++;
          seenEnvSecret = env.INTERNAL_HOP_SECRET;
          seenCtx = execCtx;
          return req.headers.get("x-internal-secret") === env.INTERNAL_HOP_SECRET ? "internal" : "public";
        },
        serve: { route: () => "/mixed" },
      },
    );

    const env: TestEnv = { INTERNAL_HOP_SECRET: "shared-hop-secret" };

    // 1. Untrusted caller (wrong secret): classified once, stripped.
    const pubRes = await wrapped.fetch?.(
      new Request("https://api.example/mixed", {
        headers: { baggage: "app.tenant=org_spoof, keep=1", "x-internal-secret": "wrong" },
      }),
      env,
      ctx,
    );
    assert.equal(classifierCalls, 1, "trustBoundary classifier must be called exactly once per request");
    assert.equal(seenEnvSecret, "shared-hop-secret");
    assert.equal(seenCtx, ctx);
    assert.deepEqual(await pubRes?.json(), { baggage: "keep=1", tenant: null });

    // 2. Trusted internal hop (matching env secret): classified once, kept.
    const intRes = await wrapped.fetch?.(
      new Request("https://api.example/mixed", {
        headers: {
          baggage: "app.tenant=org_real, keep=1",
          "x-internal-secret": "shared-hop-secret",
        },
      }),
      env,
      ctx,
    );
    assert.equal(classifierCalls, 2, "second request must also invoke classifier exactly once");
    assert.deepEqual(await intRes?.json(), {
      baggage: "app.tenant=org_real, keep=1",
      tenant: "org_real",
    });

    await Promise.all(waits);
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("two tenants interleaved concurrently in one isolate stay completely separate across spans, logs, and metrics", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "interleaved-isolate",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: { endpoint: sink.url, protocol: "http/json", temporalityPreference: "cumulative" },
  });

  try {
    const tracer = telemetry.tracerProvider.getTracer("app");
    const meter = telemetry.meterProvider.getMeter("app");
    const ops = meter.createCounter("tenant.ops");
    const dur = meter.createHistogram("tenant.duration");

    const runRequest = (tenant: string, steps: readonly number[]) =>
      withTenant(TENANT, tenant, async () => {
        return tracer.startActiveSpan(`req.${tenant}`, async (span) => {
          try {
            const seen: (string | undefined)[] = [];
            for (const step of steps) {
              await new Promise((r) => setTimeout(r, step));
              seen.push(currentTenant(TENANT));
              telemetry.logger.info(`step-${tenant}-${step}`);
              ops.add(1);
              dur.record(step);
            }
            return seen;
          } finally {
            span.end();
          }
        });
      });

    const [seenA, seenB] = await Promise.all([
      runRequest("org_alpha", [8, 16, 4]),
      runRequest("org_beta", [4, 10, 12]),
    ]);

    assert.deepEqual(seenA, ["org_alpha", "org_alpha", "org_alpha"]);
    assert.deepEqual(seenB, ["org_beta", "org_beta", "org_beta"]);

    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    assert.equal(attrs(spans.find((s) => s.name === "req.org_alpha") as Json)["app.tenant"], "org_alpha");
    assert.equal(attrs(spans.find((s) => s.name === "req.org_beta") as Json)["app.tenant"], "org_beta");

    const logs = flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    for (const l of logs) {
      const body = String((l.body as Json)?.stringValue ?? "");
      if (body.startsWith("step-org_alpha-")) {
        assert.equal(attrs(l)["app.tenant"], "org_alpha");
      } else if (body.startsWith("step-org_beta-")) {
        assert.equal(attrs(l)["app.tenant"], "org_beta");
      }
    }

    const metricsList = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");
    const opsMetric = metricsList.find((m) => m.name === "tenant.ops");
    const opsDps = ((opsMetric?.sum as Json)?.dataPoints ?? []) as Json[];
    assert.equal(numberVal(opsDps.find((d) => attrs(d)["app.tenant"] === "org_alpha")), 3);
    assert.equal(numberVal(opsDps.find((d) => attrs(d)["app.tenant"] === "org_beta")), 3);

    const durMetric = metricsList.find((m) => m.name === "tenant.duration");
    const durDps = ((durMetric?.histogram as Json)?.dataPoints ?? []) as Json[];
    const durA = durDps.find((d) => attrs(d)["app.tenant"] === "org_alpha");
    const durB = durDps.find((d) => attrs(d)["app.tenant"] === "org_beta");
    assert.equal(Number(durA?.count), 3);
    assert.equal(Number(durA?.sum), 28);
    assert.equal(Number(durB?.count), 3);
    assert.equal(Number(durB?.sum), 26);
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("cumulative and delta exports agree on totals for Counter, UpDownCounter, and Histogram across flushes", async () => {
  const cumSink = await startOtlpSink();
  const deltaSink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "totals-agree",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    baggageAttributes: [TENANT],
    exporter: {
      name: "legacy",
      endpoint: cumSink.url,
      protocol: "http/json",
      temporalityPreference: "cumulative",
    },
    additionalExporters: [
      {
        name: "gateway",
        endpoint: deltaSink.url,
        protocol: "http/json",
        temporalityPreference: "delta",
      },
    ],
  });

  try {
    const meter = telemetry.meterProvider.getMeter("app");
    const counter = meter.createCounter("agree.counter");
    const udc = meter.createUpDownCounter("agree.udc");
    const hist = meter.createHistogram("agree.hist");

    // Flush 1
    await withTenant(TENANT, "org_a", async () => {
      counter.add(2);
      udc.add(4);
      hist.record(10);
    });
    await withTenant(TENANT, "org_b", async () => {
      counter.add(1);
      udc.add(2);
      hist.record(50);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    // Flush 2
    await withTenant(TENANT, "org_a", async () => {
      counter.add(5);
      udc.add(-1);
      hist.record(20);
    });
    await withTenant(TENANT, "org_b", async () => {
      counter.add(3);
      udc.add(1);
      hist.record(30);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    // Flush 3
    await withTenant(TENANT, "org_a", async () => {
      counter.add(3);
      udc.add(2);
      hist.record(30);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const sumDeltaByTenant = (metricName: string, tenant: string): number => {
      let total = 0;
      for (const m of flat(deltaSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")) {
        if (m.name !== metricName) continue;
        for (const dp of ((m.sum as Json)?.dataPoints ?? []) as Json[]) {
          if (attrs(dp)["app.tenant"] === tenant) total += numberVal(dp);
        }
      }
      return total;
    };

    const lastCumByTenant = (
      metricName: string,
      tenant: string,
      sink: { metrics(): readonly unknown[] } = cumSink,
    ): number => {
      let last = Number.NaN;
      for (const m of flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")) {
        if (m.name !== metricName) continue;
        for (const dp of ((m.sum as Json)?.dataPoints ?? []) as Json[]) {
          if (attrs(dp)["app.tenant"] === tenant) last = numberVal(dp);
        }
      }
      return last;
    };

    for (const tenant of ["org_a", "org_b"]) {
      assert.equal(
        sumDeltaByTenant("agree.counter", tenant),
        lastCumByTenant("agree.counter", tenant),
        `counter totals must agree for ${tenant}`,
      );
      // An UpDownCounter is CUMULATIVE under the delta preference, so both sinks carry the level.
      assert.equal(
        lastCumByTenant("agree.udc", tenant, deltaSink),
        lastCumByTenant("agree.udc", tenant),
        `UpDownCounter totals must agree for ${tenant}`,
      );
    }
    for (const m of flat(deltaSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")) {
      if (m.name === "agree.udc") assert.equal((m.sum as Json).aggregationTemporality, 2);
    }
    assert.equal(sumDeltaByTenant("agree.counter", "org_a"), 10);
    assert.equal(sumDeltaByTenant("agree.counter", "org_b"), 4);
    assert.equal(lastCumByTenant("agree.udc", "org_a"), 5);
    assert.equal(lastCumByTenant("agree.udc", "org_b"), 3);

    // Histogram counts and sums agree across flushes.
    for (const tenant of ["org_a", "org_b"]) {
      let deltaCount = 0;
      let deltaSum = 0;
      for (const m of flat(deltaSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")) {
        if (m.name !== "agree.hist") continue;
        for (const dp of ((m.histogram as Json)?.dataPoints ?? []) as Json[]) {
          if (attrs(dp)["app.tenant"] === tenant) {
            deltaCount += Number(dp.count);
            deltaSum += Number(dp.sum);
          }
        }
      }
      let cumCount = 0;
      let cumSum = 0;
      for (const m of flat(cumSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")) {
        if (m.name !== "agree.hist") continue;
        for (const dp of ((m.histogram as Json)?.dataPoints ?? []) as Json[]) {
          if (attrs(dp)["app.tenant"] === tenant) {
            cumCount = Number(dp.count);
            cumSum = Number(dp.sum);
          }
        }
      }
      assert.equal(deltaCount, cumCount, `histogram count must agree for ${tenant}`);
      assert.equal(deltaSum, cumSum, `histogram sum must agree for ${tenant}`);
    }
  } finally {
    await telemetry.shutdown();
    await cumSink.close();
    await deltaSink.close();
  }
});
