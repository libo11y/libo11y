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
      { telemetry, route: () => "/do/sync", trustBoundary: "internal" },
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

test("B1: a hanging additional exporter never starves the primary exporter on any signal under a tight deadline", async () => {
  const legacySink = await startOtlpSink();
  let extraAborts = 0;
  const telemetry = await createTelemetry({
    serviceName: "b1-hang",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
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
    await withTenant("org_prod", async () => {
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

test("B1: a 503-retrying additional exporter never blocks or starves the primary exporter", async () => {
  const legacySink = await startOtlpSink();
  let extraAttempts = 0;
  const telemetry = await createTelemetry({
    serviceName: "b1-503",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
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
    await withTenant("org_prod", async () => {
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

test("B1: a fast-failing additional metric reader never short-circuits a slower healthy primary metric reader", async () => {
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

test("H2: tenant baggage and trace context survive Durable Object RPC calls automatically without leaking envelope args", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "do-rpc-tenant",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
    exporter: { endpoint: sink.url, protocol: "http/json" },
  });

  try {
    let seenArgs: unknown[] = [];
    let seenTenantInDo: string | undefined;
    const doMethods = traceDurableObjectMethods(
      "ChannelObject",
      {
        async postMessage(...args: unknown[]): Promise<string> {
          seenArgs = args;
          seenTenantInDo = currentTenant({ telemetry });
          telemetry.logger.info("do rpc handled");
          telemetry.meterProvider.getMeter("do").createCounter("do.rpc.calls").add(1);
          return `posted:${String(args[0])}`;
        },
      },
      { telemetry },
    );

    // Simulate Cloudflare RPC boundary: structured clone args and run in ROOT_CONTEXT (no shared ALS).
    const rpcBoundary = {
      postMessage(...args: unknown[]): Promise<string> {
        const cloned = structuredClone(args);
        return context.with(ROOT_CONTEXT, () => doMethods.postMessage(...cloned));
      },
    };
    const stub = traceDurableObjectStub("ChannelObject", rpcBoundary, { telemetry });

    let result = "";
    await withTenant(
      "org_rpc",
      async () => {
        await telemetry.tracerProvider.getTracer("app").startActiveSpan("api.handler", async (span) => {
          result = await stub.postMessage("hello");
          span.end();
        });
      },
      { telemetry },
    );

    assert.equal(result, "posted:hello");
    assert.deepEqual(seenArgs, ["hello"], "DO method must not receive the internal RPC carrier envelope");
    assert.equal(seenTenantInDo, "org_rpc", "DO RPC method must inherit caller tenant");

    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const clientSpan = spans.find((s) => s.name === "ChannelObject/postMessage" && s.kind === 3);
    const serverSpan = spans.find((s) => s.name === "ChannelObject/postMessage" && s.kind === 2);
    assert.ok(clientSpan, "missing DO RPC client span");
    assert.ok(serverSpan, "missing DO RPC server span");
    assert.equal(serverSpan.traceId, clientSpan.traceId, "DO RPC server span must join caller trace");
    assert.equal(serverSpan.parentSpanId, clientSpan.spanId);
    assert.equal(attrs(clientSpan)["teeming.tenant"], "org_rpc");
    assert.equal(attrs(serverSpan)["teeming.tenant"], "org_rpc");

    const logs = flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const doLog = logs.find((l) => (l.body as Json)?.stringValue === "do rpc handled");
    assert.equal(attrs(doLog as Json)["teeming.tenant"], "org_rpc");

    const doMetric = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").find(
      (m) => m.name === "do.rpc.calls",
    );
    const dp = ((doMetric?.sum as Json)?.dataPoints as Json[] | undefined)?.[0];
    assert.equal(attrs(dp as Json)["teeming.tenant"], "org_rpc");
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("H2: tenant baggage and trace context survive service-binding RPC calls via traceServiceBinding and traceRpcMethods", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "svc-rpc-tenant",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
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
          seenTenantInSvc = currentTenant({ telemetry });
          telemetry.logger.info("svc rpc charged");
          return Number(args[0]) * 2;
        },
      },
      { telemetry },
    );

    const bindingBoundary = {
      charge(...args: unknown[]): Promise<number> {
        const cloned = structuredClone(args);
        return context.with(ROOT_CONTEXT, () => entrypoint.charge(...cloned));
      },
    };
    const svc = traceServiceBinding("BillingWorker", bindingBoundary, { telemetry });

    const total = await withTenant(
      "org_billing",
      async () => {
        return telemetry.tracerProvider.getTracer("app").startActiveSpan("checkout", async (span) => {
          try {
            return await svc.charge(25);
          } finally {
            span.end();
          }
        });
      },
      { telemetry },
    );

    assert.equal(total, 50);
    assert.deepEqual(seenArgs, [25]);
    assert.equal(seenTenantInSvc, "org_billing");

    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const spans = flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const clientSpan = spans.find((s) => s.name === "BillingWorker/charge" && s.kind === 3);
    const serverSpan = spans.find((s) => s.name === "BillingWorker/charge" && s.kind === 2);
    assert.ok(clientSpan && serverSpan);
    assert.equal(serverSpan.traceId, clientSpan.traceId);
    assert.equal(serverSpan.parentSpanId, clientSpan.spanId);
    assert.equal(attrs(clientSpan)["rpc.system.name"], "cloudflare_workers_rpc");
    assert.equal(attrs(serverSpan)["teeming.tenant"], "org_billing");
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("H3: in delta mode, UpDownCounters export DELTA temporality (never cumulative without isolate identity)", async () => {
  const cumulativeSink = await startOtlpSink();
  const deltaSink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "udc-delta-test",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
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
    await withTenant("org_a", async () => {
      udc.add(5);
      udc.add(-2);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    await withTenant("org_a", async () => {
      udc.add(-1);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    const deltaMetrics = flat(deltaSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
      (m) => m.name === "ws.active_connections",
    );
    assert.equal(deltaMetrics.length, 2, "expected two delta flushes for UpDownCounter");
    for (const m of deltaMetrics) {
      const sum = m.sum as Json;
      assert.equal(sum.aggregationTemporality, 1, "delta mode UpDownCounter must use DELTA temporality (1)");
      assert.equal(sum.isMonotonic, false);
    }
    const deltaValues = deltaMetrics.map((m) => numberVal(((m.sum as Json).dataPoints as Json[])[0]));
    assert.deepEqual(deltaValues, [3, -1]);

    // Delta resource has no service.instance.id.
    for (const req of deltaSink.metrics() as Json[]) {
      for (const rm of (req.resourceMetrics ?? []) as Json[]) {
        assert.equal(attrs(rm.resource as Json)["service.instance.id"], undefined);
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

test("M2/L2: instrument() passes (request, env, ctx) to trustBoundary classifier and invokes it exactly once per request", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "classifier-once",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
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
            tenant: currentTenant({ telemetry }) ?? null,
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
        headers: { baggage: "teeming.tenant=org_spoof, keep=1", "x-internal-secret": "wrong" },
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
          baggage: "teeming.tenant=org_real, keep=1",
          "x-internal-secret": "shared-hop-secret",
        },
      }),
      env,
      ctx,
    );
    assert.equal(classifierCalls, 2, "second request must also invoke classifier exactly once");
    assert.deepEqual(await intRes?.json(), {
      baggage: "teeming.tenant=org_real, keep=1",
      tenant: "org_real",
    });

    await Promise.all(waits);
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("M3: two tenants interleaved concurrently in one isolate stay completely separate across spans, logs, and metrics", async () => {
  const sink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "interleaved-isolate",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
    exporter: { endpoint: sink.url, protocol: "http/json", temporalityPreference: "cumulative" },
  });

  try {
    const tracer = telemetry.tracerProvider.getTracer("app");
    const meter = telemetry.meterProvider.getMeter("app");
    const ops = meter.createCounter("tenant.ops");
    const dur = meter.createHistogram("tenant.duration");

    const runRequest = (tenant: string, steps: readonly number[]) =>
      withTenant(tenant, async () => {
        return tracer.startActiveSpan(`req.${tenant}`, async (span) => {
          try {
            const seen: (string | undefined)[] = [];
            for (const step of steps) {
              await new Promise((r) => setTimeout(r, step));
              seen.push(currentTenant());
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
    assert.equal(attrs(spans.find((s) => s.name === "req.org_alpha") as Json)["teeming.tenant"], "org_alpha");
    assert.equal(attrs(spans.find((s) => s.name === "req.org_beta") as Json)["teeming.tenant"], "org_beta");

    const logs = flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    for (const l of logs) {
      const body = String((l.body as Json)?.stringValue ?? "");
      if (body.startsWith("step-org_alpha-")) {
        assert.equal(attrs(l)["teeming.tenant"], "org_alpha");
      } else if (body.startsWith("step-org_beta-")) {
        assert.equal(attrs(l)["teeming.tenant"], "org_beta");
      }
    }

    const metricsList = flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics");
    const opsMetric = metricsList.find((m) => m.name === "tenant.ops");
    const opsDps = ((opsMetric?.sum as Json)?.dataPoints ?? []) as Json[];
    assert.equal(numberVal(opsDps.find((d) => attrs(d)["teeming.tenant"] === "org_alpha")), 3);
    assert.equal(numberVal(opsDps.find((d) => attrs(d)["teeming.tenant"] === "org_beta")), 3);

    const durMetric = metricsList.find((m) => m.name === "tenant.duration");
    const durDps = ((durMetric?.histogram as Json)?.dataPoints ?? []) as Json[];
    const durA = durDps.find((d) => attrs(d)["teeming.tenant"] === "org_alpha");
    const durB = durDps.find((d) => attrs(d)["teeming.tenant"] === "org_beta");
    assert.equal(Number(durA?.count), 3);
    assert.equal(Number(durA?.sum), 28);
    assert.equal(Number(durB?.count), 3);
    assert.equal(Number(durB?.sum), 26);
  } finally {
    await telemetry.shutdown();
    await sink.close();
  }
});

test("M3: cumulative and delta exports agree on totals for Counter, UpDownCounter, and Histogram across flushes", async () => {
  const cumSink = await startOtlpSink();
  const deltaSink = await startOtlpSink();
  const telemetry = await setup({
    serviceName: "totals-agree",
    environment: "staging",
    console: false,
    startupSummary: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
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
    await withTenant("org_a", async () => {
      counter.add(2);
      udc.add(4);
      hist.record(10);
    });
    await withTenant("org_b", async () => {
      counter.add(1);
      udc.add(2);
      hist.record(50);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    // Flush 2
    await withTenant("org_a", async () => {
      counter.add(5);
      udc.add(-1);
      hist.record(20);
    });
    await withTenant("org_b", async () => {
      counter.add(3);
      udc.add(1);
      hist.record(30);
    });
    await scheduleFlush({ waitUntil() {} }, telemetry, { forceMetrics: true });

    // Flush 3
    await withTenant("org_a", async () => {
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
          if (attrs(dp)["teeming.tenant"] === tenant) total += numberVal(dp);
        }
      }
      return total;
    };

    const lastCumByTenant = (metricName: string, tenant: string): number => {
      let last = Number.NaN;
      for (const m of flat(cumSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")) {
        if (m.name !== metricName) continue;
        for (const dp of ((m.sum as Json)?.dataPoints ?? []) as Json[]) {
          if (attrs(dp)["teeming.tenant"] === tenant) last = numberVal(dp);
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
      assert.equal(
        sumDeltaByTenant("agree.udc", tenant),
        lastCumByTenant("agree.udc", tenant),
        `UpDownCounter totals must agree for ${tenant}`,
      );
    }
    assert.equal(sumDeltaByTenant("agree.counter", "org_a"), 10);
    assert.equal(sumDeltaByTenant("agree.counter", "org_b"), 4);
    assert.equal(sumDeltaByTenant("agree.udc", "org_a"), 5);
    assert.equal(sumDeltaByTenant("agree.udc", "org_b"), 3);

    // Histogram counts and sums agree across flushes.
    for (const tenant of ["org_a", "org_b"]) {
      let deltaCount = 0;
      let deltaSum = 0;
      for (const m of flat(deltaSink.metrics(), "resourceMetrics", "scopeMetrics", "metrics")) {
        if (m.name !== "agree.hist") continue;
        for (const dp of ((m.histogram as Json)?.dataPoints ?? []) as Json[]) {
          if (attrs(dp)["teeming.tenant"] === tenant) {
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
          if (attrs(dp)["teeming.tenant"] === tenant) {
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
