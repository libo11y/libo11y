import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  type Context,
  type ContextManager,
  context,
  propagation,
  ROOT_CONTEXT,
  type TextMapGetter,
} from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import {
  InMemoryLogRecordExporter,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MetricReader,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import { captureContext, parseCarrier, serializeCarrier, startLinkedSpan } from "./detached.ts";
import { instrumentFetch } from "./edge/fetch.ts";
import {
  makeRpcCarrierEnvelope,
  RPC_CARRIER_ENVELOPE_KEY,
  stripRpcCarrierFromArgs,
} from "./edge/rpc-carrier.ts";
import { instrumentServe } from "./edge/serve.ts";
import { stripTenantBaggage } from "./edge/tenant-edge.ts";
import { O11yError } from "./errors.ts";
import { createTelemetryWith, setupWith } from "./telemetry.ts";
import { currentTenant, stripBaggageHeader, withTenant } from "./tenant.ts";
import { createTestPlatform, exemplarStoreOf } from "./testing.ts";

class AlsContextManager implements ContextManager {
  private readonly als = new AsyncLocalStorage<Context>();
  active(): Context {
    return this.als.getStore() ?? ROOT_CONTEXT;
  }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.als.run(ctx, () => fn.apply(thisArg, args));
  }
  bind<T>(ctx: Context, target: T): T {
    if (typeof target !== "function") return target;
    return ((...args: unknown[]) =>
      this.als.run(ctx, () => (target as (...a: unknown[]) => unknown)(...args))) as T;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    this.als.disable();
    return this;
  }
}

class CollectingMetricReader extends MetricReader {
  readonly exported: ResourceMetrics[] = [];
  private readonly exporter: InMemoryMetricExporter;

  constructor(temporality: AggregationTemporality = AggregationTemporality.CUMULATIVE) {
    super({ aggregationTemporalitySelector: () => temporality });
    this.exporter = new InMemoryMetricExporter(temporality);
  }

  protected override async onForceFlush(): Promise<void> {
    const { resourceMetrics } = await this.collect();
    if (resourceMetrics.scopeMetrics.length === 0) return;
    this.exported.push(resourceMetrics);
    await new Promise<void>((resolve) => {
      this.exporter.export(resourceMetrics, () => resolve());
    });
  }

  protected override async onShutdown(): Promise<void> {
    await this.onForceFlush();
    await this.exporter.shutdown();
  }
}

const HEADERS_GETTER: TextMapGetter<Headers> = {
  keys: (carrier) => [...carrier.keys()],
  get: (carrier, key) => carrier.get(key) ?? undefined,
};

test("tenantAttribute validates non-empty baggage-safe strings", async () => {
  const platform = createTestPlatform({ contextManager: () => new AlsContextManager() });
  for (const bad of ["", "   ", "has space", "bad=key", "bad,key", 42 as unknown as string]) {
    await assert.rejects(
      () =>
        createTelemetryWith(
          { serviceName: "svc", environment: "test", hermetic: true, console: false, tenantAttribute: bad },
          platform,
        ),
      (err: unknown) => err instanceof O11yError && err.code === "INVALID_OPTION",
      `expected INVALID_OPTION for ${JSON.stringify(bad)}`,
    );
  }
});

test("withTenant stamps spans, logs (logger + bridge), and metrics, and leaves untagged work bare", async () => {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const metrics = new CollectingMetricReader();
  const platform = createTestPlatform({ contextManager: () => new AlsContextManager() });
  const telemetry = await setupWith(
    {
      serviceName: "api",
      environment: "test",
      hermetic: true,
      console: false,
      startupSummary: false,
      tenantAttribute: "teeming.tenant",
      spanExporter: spans,
      logExporter: logs,
      metricReader: metrics,
    },
    platform,
  );
  try {
    const tracer = telemetry.tracerProvider.getTracer("app");
    const meter = telemetry.meterProvider.getMeter("app");
    const counter = meter.createCounter("app.requests");
    const updown = meter.createUpDownCounter("app.inflight");
    const hist = meter.createHistogram("app.latency");
    const gauge = meter.createGauge("app.depth");
    const bridgeLogger = telemetry.loggerProvider.getLogger("bridge");

    // Work outside withTenant has no tenant attribute.
    assert.equal(currentTenant(), undefined);
    tracer.startActiveSpan("untenanted", (s) => {
      telemetry.logger.info("no tenant log");
      counter.add(1, { route: "/health" });
      s.end();
    });

    // Work inside withTenant stamps every signal across async boundaries.
    const result = await withTenant("org_alpha", async () => {
      assert.equal(currentTenant(), "org_alpha");
      return await tracer.startActiveSpan("tenanted.root", async (root) => {
        await new Promise((r) => setTimeout(r, 5));
        telemetry.logger.info("inside alpha");
        bridgeLogger.emit({ body: "bridge alpha" });
        counter.add(2, { route: "/items" });
        updown.add(1, { route: "/items" });
        hist.record(0.25, { route: "/items" });
        gauge.record(9, { route: "/items" });

        // Nested tenant switches and restores on exit.
        await withTenant("org_beta", async () => {
          assert.equal(currentTenant(), "org_beta");
          tracer.startActiveSpan("tenanted.beta", (beta) => {
            telemetry.logger.info("inside beta");
            counter.add(3, { route: "/items" });
            beta.end();
          });
        });

        assert.equal(currentTenant(), "org_alpha");

        // Clearing tenant removes it inside the nested block only.
        withTenant(undefined, () => {
          assert.equal(currentTenant(), undefined);
          tracer.startActiveSpan("tenanted.cleared", (cleared) => {
            telemetry.logger.info("cleared log");
            cleared.end();
          });
        });

        assert.equal(currentTenant(), "org_alpha");
        root.end();
        return "done";
      });
    });

    assert.equal(result, "done");
    assert.equal(currentTenant(), undefined);
    await telemetry.forceFlush();

    const byName = (name: string): ReadableSpan | undefined =>
      spans.getFinishedSpans().find((s) => s.name === name);
    assert.equal(byName("untenanted")?.attributes["teeming.tenant"], undefined);
    assert.equal(byName("tenanted.root")?.attributes["teeming.tenant"], "org_alpha");
    assert.equal(byName("tenanted.beta")?.attributes["teeming.tenant"], "org_beta");
    assert.equal(byName("tenanted.cleared")?.attributes["teeming.tenant"], undefined);

    const logByBody = (body: string): ReadableLogRecord | undefined =>
      logs.getFinishedLogRecords().find((l) => l.body === body);
    assert.equal(logByBody("no tenant log")?.attributes["teeming.tenant"], undefined);
    assert.equal(logByBody("inside alpha")?.attributes["teeming.tenant"], "org_alpha");
    assert.equal(logByBody("bridge alpha")?.attributes["teeming.tenant"], "org_alpha");
    assert.equal(logByBody("inside beta")?.attributes["teeming.tenant"], "org_beta");
    assert.equal(logByBody("cleared log")?.attributes["teeming.tenant"], undefined);

    const collected = metrics.exported.at(-1);
    assert.ok(collected);
    const withExemplars = exemplarStoreOf(telemetry).attach(collected);
    const findMetric = (name: string) =>
      withExemplars.scopeMetrics.flatMap((sm) => sm.metrics).find((m) => m.descriptor.name === name);

    const reqPoints = findMetric("app.requests")?.dataPoints ?? [];
    assert.equal(reqPoints.length, 3);
    assert.ok(
      reqPoints.some((p) => p.attributes.route === "/health" && p.attributes["teeming.tenant"] === undefined),
    );
    const alphaPoint = reqPoints.find((p) => p.attributes["teeming.tenant"] === "org_alpha");
    assert.equal(alphaPoint?.value, 2);
    assert.ok(
      ((alphaPoint as { exemplars?: readonly unknown[] } | undefined)?.exemplars?.length ?? 0) > 0,
      "alpha point carries an exemplar",
    );
    assert.equal(reqPoints.find((p) => p.attributes["teeming.tenant"] === "org_beta")?.value, 3);
    assert.equal(findMetric("app.inflight")?.dataPoints[0]?.attributes["teeming.tenant"], "org_alpha");
    assert.equal(findMetric("app.latency")?.dataPoints[0]?.attributes["teeming.tenant"], "org_alpha");
    assert.equal(findMetric("app.depth")?.dataPoints[0]?.attributes["teeming.tenant"], "org_alpha");
  } finally {
    await telemetry.shutdown();
  }
});

test("withTenant propagates as W3C baggage on instrumentFetch and detached Carriers, and stamps HTTP duration metrics", async () => {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const metrics = new CollectingMetricReader();
  const platform = createTestPlatform({ contextManager: () => new AlsContextManager() });
  const telemetry = await setupWith(
    {
      serviceName: "api",
      environment: "test",
      hermetic: true,
      console: false,
      startupSummary: false,
      tenantAttribute: "teeming.tenant",
      spanExporter: spans,
      logExporter: logs,
      metricReader: metrics,
    },
    platform,
  );
  try {
    let seenHeaders: Headers | undefined;
    const downstream = instrumentServe(
      async (req) => {
        seenHeaders = new Headers(req.headers);
        telemetry.logger.info("downstream handled");
        return new Response("ok");
      },
      { telemetry, route: () => "/internal/work", trustBoundary: "internal" },
    );

    const tracedFetch = instrumentFetch(
      (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        return downstream(req);
      }) as typeof fetch,
      { telemetry },
    );

    let serializedCarrier = "";
    await withTenant("org_prop", async () => {
      await telemetry.tracerProvider.getTracer("app").startActiveSpan("caller", async (span) => {
        await tracedFetch("http://internal.svc/internal/work");
        serializedCarrier = serializeCarrier(captureContext(telemetry));
        span.end();
      });
    });

    assert.ok(seenHeaders?.get("baggage")?.includes("teeming.tenant=org_prop"));
    const parsed = parseCarrier(serializedCarrier);
    assert.ok(parsed?.baggage?.includes("teeming.tenant=org_prop"));

    // Queue/outbox consumer restores tenant baggage from the detached Carrier.
    const { context: linkedCtx, span: linkedSpan } = startLinkedSpan(telemetry, parsed, "consume.job");
    context.with(linkedCtx, () => {
      telemetry.logger.info("job consumed");
    });
    linkedSpan.end();

    await telemetry.forceFlush();

    const serverSpan = spans.getFinishedSpans().find((s) => s.name === "GET /internal/work");
    assert.equal(serverSpan?.attributes["teeming.tenant"], "org_prop");
    const clientSpan = spans.getFinishedSpans().find((s) => s.name === "GET");
    assert.equal(clientSpan?.attributes["teeming.tenant"], "org_prop");
    const consumeSpan = spans.getFinishedSpans().find((s) => s.name === "consume.job");
    assert.equal(consumeSpan?.attributes["teeming.tenant"], "org_prop");

    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "downstream handled")?.attributes["teeming.tenant"],
      "org_prop",
    );
    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "job consumed")?.attributes["teeming.tenant"],
      "org_prop",
    );

    const collected = metrics.exported.at(-1);
    const findMetric = (name: string) =>
      collected?.scopeMetrics.flatMap((sm) => sm.metrics).find((m) => m.descriptor.name === name);
    assert.equal(
      findMetric("http.client.request.duration")?.dataPoints[0]?.attributes["teeming.tenant"],
      "org_prop",
    );
    assert.equal(
      findMetric("http.server.request.duration")?.dataPoints[0]?.attributes["teeming.tenant"],
      "org_prop",
    );
  } finally {
    await telemetry.shutdown();
  }
});

test("stripBaggageHeader and stripTenantBaggage remove only the tenant key", () => {
  assert.equal(stripBaggageHeader("teeming.tenant=org_evil", "teeming.tenant"), undefined);
  assert.equal(stripBaggageHeader("teeming.tenant=org_evil, foo=bar", "teeming.tenant"), "foo=bar");
  assert.equal(
    stripBaggageHeader(
      "foo=1, teeming.tenant=org_evil;meta=x, bar=2, teeming.tenant=org_evil2",
      "teeming.tenant",
    ),
    "foo=1, bar=2",
  );
  assert.equal(stripBaggageHeader("teeming%2Etenant=org_evil, keep=yes", "teeming.tenant"), "keep=yes");
  assert.equal(stripBaggageHeader("foo=1, bar=2", "teeming.tenant"), "foo=1, bar=2");

  const req = new Request("https://public.example/items", {
    method: "POST",
    headers: { baggage: "teeming.tenant=org_spoof, trace.keep=1", "x-custom": "ok" },
    body: "payload",
  });
  const stripped = stripTenantBaggage(req, "teeming.tenant");
  assert.notEqual(stripped, req);
  assert.equal(stripped.headers.get("baggage"), "trace.keep=1");
  assert.equal(stripped.headers.get("x-custom"), "ok");

  // No-op when baggage does not carry the tenant attribute.
  const clean = new Request("https://public.example/items", { headers: { baggage: "other=1" } });
  assert.equal(stripTenantBaggage(clean, "teeming.tenant"), clean);
});

test("instrumentServe strips inbound tenant baggage on public trust boundary and keeps it on internal", async () => {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const metrics = new CollectingMetricReader();
  const platform = createTestPlatform({ contextManager: () => new AlsContextManager() });
  const telemetry = await setupWith(
    {
      serviceName: "edge",
      environment: "test",
      hermetic: true,
      console: false,
      startupSummary: false,
      tenantAttribute: "teeming.tenant",
      spanExporter: spans,
      logExporter: logs,
      metricReader: metrics,
    },
    platform,
  );
  try {
    let publicSawBaggageHeader: string | null = null;
    let publicSawOtherBaggage: string | undefined;
    let publicSawTenant: string | undefined;

    const handler = instrumentServe(
      async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/public") {
          publicSawBaggageHeader = req.headers.get("baggage");
          publicSawOtherBaggage = propagation.getBaggage(context.active())?.getEntry("other.key")?.value;
          publicSawTenant = currentTenant();
          telemetry.logger.info("public log");
        } else {
          telemetry.logger.info("internal log");
        }
        return new Response("ok");
      },
      {
        telemetry,
        route: (req) => new URL(req.url).pathname,
        trustBoundary: (req) => (new URL(req.url).pathname === "/public" ? "public" : "internal"),
      },
    );

    const headers = { baggage: "teeming.tenant=org_spoof, other.key=kept" };
    await handler(new Request("https://edge.test/public", { headers }));
    await handler(new Request("https://edge.test/internal", { headers }));
    await telemetry.forceFlush();

    assert.equal(publicSawBaggageHeader, "other.key=kept");
    assert.equal(publicSawOtherBaggage, "kept");
    assert.equal(publicSawTenant, undefined);

    const publicSpan = spans.getFinishedSpans().find((s) => s.name === "GET /public");
    const internalSpan = spans.getFinishedSpans().find((s) => s.name === "GET /internal");
    assert.equal(publicSpan?.attributes["teeming.tenant"], undefined);
    assert.equal(internalSpan?.attributes["teeming.tenant"], "org_spoof");

    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "public log")?.attributes["teeming.tenant"],
      undefined,
    );
    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "internal log")?.attributes["teeming.tenant"],
      "org_spoof",
    );

    const extracted = telemetry.propagator.extract(
      ROOT_CONTEXT,
      new Headers({ baggage: "other.key=kept" }),
      HEADERS_GETTER,
    );
    assert.equal(propagation.getBaggage(extracted)?.getEntry("other.key")?.value, "kept");

    // H1: direct instrumentServe with tenantAttribute configured must default to "public" even
    // when neither publicEndpoint nor trustBoundary is specified.
    let defaultSawBaggage: string | null = null;
    let defaultSawTenant: string | undefined;
    const defaultHandler = instrumentServe(
      async (req) => {
        defaultSawBaggage = req.headers.get("baggage");
        defaultSawTenant = currentTenant();
        telemetry.logger.info("default public log");
        return new Response("ok");
      },
      { telemetry, route: () => "/default-public" },
    );
    await defaultHandler(new Request("https://edge.test/default-public", { headers }));
    await telemetry.forceFlush();

    assert.equal(defaultSawBaggage, "other.key=kept");
    assert.equal(defaultSawTenant, undefined);
    const defaultSpan = spans.getFinishedSpans().find((s) => s.name === "GET /default-public");
    assert.equal(defaultSpan?.attributes["teeming.tenant"], undefined);
    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "default public log")?.attributes["teeming.tenant"],
      undefined,
    );
  } finally {
    await telemetry.shutdown();
  }
});

test("additional exporters fan out spans, logs, and metrics independently without fast-fail dropping siblings", async () => {
  const slowSpans: ReadableSpan[] = [];
  const slowLogs: ReadableLogRecord[] = [];
  const primaryReader = new CollectingMetricReader(AggregationTemporality.CUMULATIVE);
  const deltaReader = new CollectingMetricReader(AggregationTemporality.DELTA);

  const failingSpanExporter: SpanExporter = {
    export(_spans, cb: (r: ExportResult) => void) {
      cb({ code: ExportResultCode.FAILED, error: new Error("fast span failure") });
    },
    shutdown: async () => {},
  };
  const slowHealthySpanExporter: SpanExporter = {
    export(items, cb: (r: ExportResult) => void) {
      setTimeout(() => {
        slowSpans.push(...items);
        cb({ code: ExportResultCode.SUCCESS });
      }, 30);
    },
    shutdown: async () => {},
  };
  const failingLogExporter: LogRecordExporter = {
    export(_records, cb: (r: ExportResult) => void) {
      cb({ code: ExportResultCode.FAILED, error: new Error("fast log failure") });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const slowHealthyLogExporter: LogRecordExporter = {
    export(items, cb: (r: ExportResult) => void) {
      setTimeout(() => {
        slowLogs.push(...items);
        cb({ code: ExportResultCode.SUCCESS });
      }, 30);
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };

  const platform = createTestPlatform({
    contextManager: () => new AlsContextManager(),
    buildExporters: () => ({
      spanExporter: failingSpanExporter,
      additionalSpanExporters: [slowHealthySpanExporter],
      logExporter: failingLogExporter,
      additionalLogExporters: [slowHealthyLogExporter],
      metricReader: primaryReader,
      additionalMetricReaders: [deltaReader],
    }),
  });

  const telemetry = await createTelemetryWith(
    {
      serviceName: "dual",
      environment: "test",
      console: false,
      startupSummary: false,
      runtimeMetrics: false,
    },
    platform,
  );
  try {
    telemetry.tracerProvider.getTracer("app").startSpan("dual.span").end();
    telemetry.logger.info("dual log");
    telemetry.meterProvider.getMeter("app").createCounter("dual.counter").add(5);

    await telemetry.forceFlush();

    assert.equal(slowSpans.length, 1, "healthy slow span exporter finished despite fast sibling failure");
    assert.equal(slowSpans[0]?.name, "dual.span");
    assert.equal(slowLogs.length, 1, "healthy slow log exporter finished despite fast sibling failure");
    assert.equal(slowLogs[0]?.body, "dual log");

    const cumMetric = primaryReader.exported[0]?.scopeMetrics[0]?.metrics[0];
    const deltaMetric = deltaReader.exported[0]?.scopeMetrics[0]?.metrics[0];
    assert.equal(cumMetric?.aggregationTemporality, AggregationTemporality.CUMULATIVE);
    assert.equal(deltaMetric?.aggregationTemporality, AggregationTemporality.DELTA);
    assert.equal(cumMetric?.dataPoints[0]?.value, 5);
    assert.equal(deltaMetric?.dataPoints[0]?.value, 5);
  } finally {
    await telemetry.shutdown();
  }
});

test("M-a/L2/L3: RPC carrier HMAC-SHA256 matches node:crypto, enforces 32-byte secret, binds target+method, and rejects forged or replayed envelopes leaving args untouched", () => {
  const carrier = {
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    tracestate: "vendor=1",
    baggage: "teeming.tenant=org_real",
  };
  const binding = { target: "ChannelObject", method: "postMessage" };

  // L2: secrets shorter than 32 UTF-8 bytes reject with INVALID_OPTION.
  assert.throws(
    () => makeRpcCarrierEnvelope(carrier, "too-short-secret", binding),
    (err: unknown) => err instanceof O11yError && err.code === "INVALID_OPTION",
  );
  assert.throws(
    () => makeRpcCarrierEnvelope(carrier, new Uint8Array(31), binding),
    (err: unknown) => err instanceof O11yError && err.code === "INVALID_OPTION",
  );

  for (const secret of ["0123456789abcdef0123456789abcdef", "k".repeat(96)]) {
    const env = makeRpcCarrierEnvelope(carrier, secret, binding);
    const canonical = `v1:${binding.target.length}:${binding.target}:${binding.method.length}:${binding.method}:${carrier.traceparent.length}:${carrier.traceparent}:${carrier.tracestate.length}:${carrier.tracestate}:${carrier.baggage.length}:${carrier.baggage}`;
    const expectedMac = createHmac("sha256", secret).update(canonical).digest("hex");
    assert.equal(env.mac, expectedMac, `HMAC-SHA256 mismatch for secret length ${secret.length}`);

    const ok = stripRpcCarrierFromArgs(["hello", env], secret, binding);
    assert.deepEqual(ok.args, ["hello"]);
    assert.deepEqual(ok.carrier, carrier);

    // Wrong secret leaves args untouched.
    const wrong = stripRpcCarrierFromArgs(["hello", env], "fedcba9876543210fedcba9876543210", binding);
    assert.deepEqual(wrong.args, ["hello", env]);
    assert.equal(wrong.carrier, undefined);

    // L3: cross-method replay leaves args untouched and ignores envelope.
    const wrongMethod = stripRpcCarrierFromArgs(["hello", env], secret, {
      target: "ChannelObject",
      method: "deleteRoom",
    });
    assert.deepEqual(wrongMethod.args, ["hello", env]);
    assert.equal(wrongMethod.carrier, undefined);

    // L3: cross-target replay leaves args untouched and ignores envelope.
    const wrongTarget = stripRpcCarrierFromArgs(["hello", env], secret, {
      target: "OtherObject",
      method: "postMessage",
    });
    assert.deepEqual(wrongTarget.args, ["hello", env]);
    assert.equal(wrongTarget.carrier, undefined);

    // Tampered carrier payload leaves args untouched.
    const tampered = {
      ...env,
      carrier: { ...carrier, baggage: "teeming.tenant=org_victim" },
    };
    const tamperedRes = stripRpcCarrierFromArgs(["hello", tampered], secret, binding);
    assert.deepEqual(tamperedRes.args, ["hello", tampered]);
    assert.equal(tamperedRes.carrier, undefined);
  }

  // Unsigned forged object from client data leaves args completely untouched.
  const forged = {
    [RPC_CARRIER_ENVELOPE_KEY]: true,
    carrier: { traceparent: "", baggage: "teeming.tenant=org_victim" },
  };
  const forgedRes = stripRpcCarrierFromArgs(["payload", forged], "0123456789abcdef0123456789abcdef", binding);
  assert.deepEqual(forgedRes.args, ["payload", forged]);
  assert.equal(forgedRes.carrier, undefined);
});
