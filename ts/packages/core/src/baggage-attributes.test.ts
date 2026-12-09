import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import {
  type Context,
  type ContextManager,
  context,
  propagation,
  ROOT_CONTEXT,
  type TextMapGetter,
  trace,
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
import {
  currentTenant,
  getBaggageValue,
  stripBaggageFromContext,
  stripBaggageHeader,
  withBaggage,
  withTenant,
} from "./baggage-attributes.ts";
import { captureContext, parseCarrier, serializeCarrier, startLinkedSpan } from "./detached.ts";
import { stripBaggageFromRequest } from "./edge/baggage-edge.ts";
import { instrumentFetch } from "./edge/fetch.ts";
import { instrumentServe } from "./edge/serve.ts";
import { O11yError } from "./errors.ts";
import { extractRpcContext, injectRpcContext, RPC_CONTEXT_KEY, takeRpcContext } from "./rpc-context.ts";
import { createTelemetryWith, setupWith } from "./telemetry.ts";
import { createTestPlatform, exemplarStoreOf } from "./testing.ts";

const TENANT = "app.tenant";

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

test("baggageAttributes accepts only arrays of RFC 7230 tokens", async () => {
  const platform = createTestPlatform({ contextManager: () => new AlsContextManager() });
  const bad: unknown[] = ["app.tenant", [""], ["has space"], ["bad=key"], ["bad,key"], [42], ["ok", "é"]];
  for (const value of bad) {
    await assert.rejects(
      () =>
        createTelemetryWith(
          {
            serviceName: "svc",
            environment: "test",
            hermetic: true,
            console: false,
            baggageAttributes: value as readonly string[],
          },
          platform,
        ),
      (err: unknown) => err instanceof O11yError && err.code === "INVALID_OPTION",
      `expected INVALID_OPTION for ${JSON.stringify(value)}`,
    );
  }
  const ok = await createTelemetryWith(
    {
      serviceName: "svc",
      environment: "test",
      hermetic: true,
      console: false,
      baggageAttributes: ["app.tenant", "app.plan", "x-y_z!#$%&'*+^`|~"],
    },
    platform,
  );
  await ok.shutdown();
});

test("withBaggage and getBaggageValue set, read, override and remove entries", () => {
  context.setGlobalContextManager(new AlsContextManager());
  try {
    assert.equal(getBaggageValue(TENANT), undefined);
    withBaggage({ [TENANT]: "org_123", "app.plan": "pro" }, () => {
      assert.equal(getBaggageValue(TENANT), "org_123");
      assert.equal(getBaggageValue("app.plan"), "pro");
      assert.equal(currentTenant(TENANT), "org_123");
      withBaggage({ [TENANT]: undefined }, () => {
        assert.equal(getBaggageValue(TENANT), undefined);
        assert.equal(getBaggageValue("app.plan"), "pro", "removing one key keeps the others");
      });
      withTenant(TENANT, "org_456", () => {
        assert.equal(currentTenant(TENANT), "org_456");
        assert.equal(getBaggageValue("app.plan"), "pro");
      });
      withTenant(TENANT, "", () => assert.equal(currentTenant(TENANT), undefined));
      assert.equal(getBaggageValue(TENANT), "org_123");
    });
    assert.equal(getBaggageValue(TENANT), undefined);
    const explicit = propagation.setBaggage(ROOT_CONTEXT, propagation.createBaggage({ k: { value: "v" } }));
    assert.equal(getBaggageValue("k", explicit), "v");
  } finally {
    context.disable();
  }
});

test("allowlisted baggage keys are stamped on spans, logs (logger + bridge) and metric points, other keys are not", async () => {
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
      baggageAttributes: [TENANT],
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
    assert.equal(currentTenant(TENANT), undefined);
    tracer.startActiveSpan("untenanted", (s) => {
      telemetry.logger.info("no tenant log");
      counter.add(1, { route: "/health" });
      s.end();
    });

    // Work inside withTenant stamps every signal across async boundaries.
    const result = await withBaggage({ [TENANT]: "org_alpha", "app.secret": "not_listed" }, async () => {
      assert.equal(currentTenant(TENANT), "org_alpha");
      return await tracer.startActiveSpan("tenanted.root", async (root) => {
        await new Promise((r) => setTimeout(r, 5));
        telemetry.logger.info("inside alpha");
        bridgeLogger.emit({ body: "bridge alpha" });
        counter.add(2, { route: "/items" });
        updown.add(1, { route: "/items" });
        hist.record(0.25, { route: "/items" });
        gauge.record(9, { route: "/items" });

        // Nested tenant switches and restores on exit.
        await withTenant(TENANT, "org_beta", async () => {
          assert.equal(currentTenant(TENANT), "org_beta");
          tracer.startActiveSpan("tenanted.beta", (beta) => {
            telemetry.logger.info("inside beta");
            counter.add(3, { route: "/items" });
            beta.end();
          });
        });

        assert.equal(currentTenant(TENANT), "org_alpha");

        // Clearing tenant removes it inside the nested block only.
        withTenant(TENANT, undefined, () => {
          assert.equal(currentTenant(TENANT), undefined);
          tracer.startActiveSpan("tenanted.cleared", (cleared) => {
            telemetry.logger.info("cleared log");
            cleared.end();
          });
        });

        assert.equal(currentTenant(TENANT), "org_alpha");
        root.end();
        return "done";
      });
    });

    assert.equal(result, "done");
    assert.equal(currentTenant(TENANT), undefined);
    await telemetry.forceFlush();

    const byName = (name: string): ReadableSpan | undefined =>
      spans.getFinishedSpans().find((s) => s.name === name);
    assert.equal(byName("untenanted")?.attributes["app.tenant"], undefined);
    assert.equal(byName("tenanted.root")?.attributes["app.tenant"], "org_alpha");
    assert.equal(byName("tenanted.beta")?.attributes["app.tenant"], "org_beta");
    assert.equal(byName("tenanted.cleared")?.attributes["app.tenant"], undefined);
    // A baggage key not listed in baggageAttributes is never copied onto any signal.
    for (const span of spans.getFinishedSpans()) assert.equal(span.attributes["app.secret"], undefined);
    for (const log of logs.getFinishedLogRecords()) assert.equal(log.attributes["app.secret"], undefined);

    const logByBody = (body: string): ReadableLogRecord | undefined =>
      logs.getFinishedLogRecords().find((l) => l.body === body);
    assert.equal(logByBody("no tenant log")?.attributes["app.tenant"], undefined);
    assert.equal(logByBody("inside alpha")?.attributes["app.tenant"], "org_alpha");
    assert.equal(logByBody("bridge alpha")?.attributes["app.tenant"], "org_alpha");
    assert.equal(logByBody("inside beta")?.attributes["app.tenant"], "org_beta");
    assert.equal(logByBody("cleared log")?.attributes["app.tenant"], undefined);

    const collected = metrics.exported.at(-1);
    assert.ok(collected);
    const withExemplars = exemplarStoreOf(telemetry).attach(collected);
    const findMetric = (name: string) =>
      withExemplars.scopeMetrics.flatMap((sm) => sm.metrics).find((m) => m.descriptor.name === name);

    const reqPoints = findMetric("app.requests")?.dataPoints ?? [];
    assert.equal(reqPoints.length, 3);
    assert.ok(
      reqPoints.some((p) => p.attributes.route === "/health" && p.attributes["app.tenant"] === undefined),
    );
    const alphaPoint = reqPoints.find((p) => p.attributes["app.tenant"] === "org_alpha");
    assert.equal(alphaPoint?.value, 2);
    assert.ok(
      ((alphaPoint as { exemplars?: readonly unknown[] } | undefined)?.exemplars?.length ?? 0) > 0,
      "alpha point carries an exemplar",
    );
    assert.equal(reqPoints.find((p) => p.attributes["app.tenant"] === "org_beta")?.value, 3);
    assert.equal(findMetric("app.inflight")?.dataPoints[0]?.attributes["app.tenant"], "org_alpha");
    assert.equal(findMetric("app.latency")?.dataPoints[0]?.attributes["app.tenant"], "org_alpha");
    assert.equal(findMetric("app.depth")?.dataPoints[0]?.attributes["app.tenant"], "org_alpha");
    for (const metric of withExemplars.scopeMetrics.flatMap((sm) => sm.metrics)) {
      for (const point of metric.dataPoints) assert.equal(point.attributes["app.secret"], undefined);
    }
  } finally {
    await telemetry.shutdown();
  }
});

test("baggage propagates through the configured propagator on instrumentFetch and detached Carriers, and stamps HTTP duration metrics", async () => {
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
      baggageAttributes: [TENANT],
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
    await withTenant(TENANT, "org_prop", async () => {
      await telemetry.tracerProvider.getTracer("app").startActiveSpan("caller", async (span) => {
        await tracedFetch("http://internal.svc/internal/work");
        serializedCarrier = serializeCarrier(captureContext(telemetry));
        span.end();
      });
    });

    assert.ok(seenHeaders?.get("baggage")?.includes("app.tenant=org_prop"));
    const parsed = parseCarrier(serializedCarrier);
    assert.ok(parsed?.baggage?.includes("app.tenant=org_prop"));

    // Queue/outbox consumer restores tenant baggage from the detached Carrier.
    const { context: linkedCtx, span: linkedSpan } = startLinkedSpan(telemetry, parsed, "consume.job");
    context.with(linkedCtx, () => {
      telemetry.logger.info("job consumed");
    });
    linkedSpan.end();

    await telemetry.forceFlush();

    const serverSpan = spans.getFinishedSpans().find((s) => s.name === "GET /internal/work");
    assert.equal(serverSpan?.attributes["app.tenant"], "org_prop");
    const clientSpan = spans.getFinishedSpans().find((s) => s.name === "GET");
    assert.equal(clientSpan?.attributes["app.tenant"], "org_prop");
    const consumeSpan = spans.getFinishedSpans().find((s) => s.name === "consume.job");
    assert.equal(consumeSpan?.attributes["app.tenant"], "org_prop");

    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "downstream handled")?.attributes["app.tenant"],
      "org_prop",
    );
    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "job consumed")?.attributes["app.tenant"],
      "org_prop",
    );

    const collected = metrics.exported.at(-1);
    const findMetric = (name: string) =>
      collected?.scopeMetrics.flatMap((sm) => sm.metrics).find((m) => m.descriptor.name === name);
    assert.equal(
      findMetric("http.client.request.duration")?.dataPoints[0]?.attributes["app.tenant"],
      "org_prop",
    );
    assert.equal(
      findMetric("http.server.request.duration")?.dataPoints[0]?.attributes["app.tenant"],
      "org_prop",
    );
  } finally {
    await telemetry.shutdown();
  }
});

test("stripBaggageHeader, stripBaggageFromRequest and stripBaggageFromContext remove only the listed keys", () => {
  const keys = [TENANT, "app.plan"];
  assert.equal(stripBaggageHeader("app.tenant=org_evil", keys), undefined);
  assert.equal(stripBaggageHeader("app.tenant=org_evil, foo=bar", keys), "foo=bar");
  assert.equal(
    stripBaggageHeader("foo=1, app.tenant=org_evil;meta=x, bar=2, app.plan=gold, app.tenant=org_evil2", keys),
    "foo=1, bar=2",
  );
  assert.equal(stripBaggageHeader("app%2Etenant=org_evil, keep=yes", keys), "keep=yes");
  assert.equal(stripBaggageHeader("foo=1, bar=2", keys), "foo=1, bar=2");
  assert.equal(stripBaggageHeader("app.tenant=org_evil", []), "app.tenant=org_evil");

  const req = new Request("https://public.example/items", {
    method: "POST",
    headers: { baggage: "app.tenant=org_spoof, trace.keep=1, app.plan=gold", "x-custom": "ok" },
    body: "payload",
  });
  const stripped = stripBaggageFromRequest(req, keys);
  assert.notEqual(stripped, req);
  assert.equal(stripped.headers.get("baggage"), "trace.keep=1");
  assert.equal(stripped.headers.get("x-custom"), "ok");

  // No-op when baggage carries none of the keys, or no keys are listed.
  const clean = new Request("https://public.example/items", { headers: { baggage: "other=1" } });
  assert.equal(stripBaggageFromRequest(clean, keys), clean);
  assert.equal(stripBaggageFromRequest(req, []), req);

  const ctx = propagation.setBaggage(
    ROOT_CONTEXT,
    propagation.createBaggage({ [TENANT]: { value: "org_spoof" }, other: { value: "kept" } }),
  );
  const cleaned = stripBaggageFromContext(ctx, keys);
  assert.equal(propagation.getBaggage(cleaned)?.getEntry(TENANT), undefined);
  assert.equal(propagation.getBaggage(cleaned)?.getEntry("other")?.value, "kept");
  assert.equal(stripBaggageFromContext(cleaned, keys), cleaned);
});

test("instrumentServe strips allowlisted inbound baggage on a public trust boundary, keeps unrelated entries, and keeps it on internal", async () => {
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
      baggageAttributes: [TENANT],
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
          publicSawTenant = currentTenant(TENANT);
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

    const headers = { baggage: "app.tenant=org_spoof, other.key=kept" };
    await handler(new Request("https://edge.test/public", { headers }));
    await handler(new Request("https://edge.test/internal", { headers }));
    await telemetry.forceFlush();

    assert.equal(publicSawBaggageHeader, "other.key=kept");
    assert.equal(publicSawOtherBaggage, "kept");
    assert.equal(publicSawTenant, undefined);

    const publicSpan = spans.getFinishedSpans().find((s) => s.name === "GET /public");
    const internalSpan = spans.getFinishedSpans().find((s) => s.name === "GET /internal");
    assert.equal(publicSpan?.attributes["app.tenant"], undefined);
    assert.equal(internalSpan?.attributes["app.tenant"], "org_spoof");

    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "public log")?.attributes["app.tenant"],
      undefined,
    );
    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "internal log")?.attributes["app.tenant"],
      "org_spoof",
    );

    const extracted = telemetry.propagator.extract(
      ROOT_CONTEXT,
      new Headers({ baggage: "other.key=kept" }),
      HEADERS_GETTER,
    );
    assert.equal(propagation.getBaggage(extracted)?.getEntry("other.key")?.value, "kept");

    // Direct instrumentServe with baggageAttributes configured defaults to "public" even
    // when neither publicEndpoint nor trustBoundary is specified.
    let defaultSawBaggage: string | null = null;
    let defaultSawTenant: string | undefined;
    const defaultHandler = instrumentServe(
      async (req) => {
        defaultSawBaggage = req.headers.get("baggage");
        defaultSawTenant = currentTenant(TENANT);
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
    assert.equal(defaultSpan?.attributes["app.tenant"], undefined);
    assert.equal(
      logs.getFinishedLogRecords().find((l) => l.body === "default public log")?.attributes["app.tenant"],
      undefined,
    );

    // stripBaggageKeys overrides the keys a public boundary strips.
    let overrideSaw: string | null = null;
    const overrideHandler = instrumentServe(
      async (req) => {
        overrideSaw = req.headers.get("baggage");
        return new Response("ok");
      },
      { telemetry, route: () => "/override", stripBaggageKeys: ["other.key"] },
    );
    await overrideHandler(new Request("https://edge.test/override", { headers }));
    assert.equal(overrideSaw, "app.tenant=org_spoof");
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

test("RPC context round trip injects W3C trace context and baggage through the configured propagator", async () => {
  const platform = createTestPlatform({ contextManager: () => new AlsContextManager() });
  const telemetry = await createTelemetryWith(
    {
      serviceName: "rpc",
      environment: "test",
      hermetic: true,
      console: false,
      startupSummary: false,
      baggageAttributes: [TENANT],
      spanExporter: new InMemorySpanExporter(),
    },
    platform,
  );
  try {
    const tracer = telemetry.tracerProvider.getTracer("app");
    const span = tracer.startSpan("caller");
    const callerCtx = propagation.setBaggage(
      trace.setSpan(ROOT_CONTEXT, span),
      propagation.createBaggage({ [TENANT]: { value: "org_123" } }),
    );
    const arg = injectRpcContext(telemetry, callerCtx);
    assert.ok(arg);
    const carrier = arg[RPC_CONTEXT_KEY];
    assert.deepEqual(Object.keys(carrier).sort(), ["baggage", "traceparent"]);
    assert.match(
      carrier.traceparent ?? "",
      new RegExp(`^00-${span.spanContext().traceId}-${span.spanContext().spanId}-01$`),
    );
    assert.equal(carrier.baggage, "app.tenant=org_123");
    // The argument is a plain, structured-cloneable object.
    assert.deepEqual(structuredClone(arg), arg);

    const { args, carrier: received } = takeRpcContext(["hello", 42, arg]);
    assert.deepEqual(args, ["hello", 42]);
    assert.ok(received);
    const extracted = extractRpcContext(received, telemetry, ROOT_CONTEXT);
    assert.equal(trace.getSpanContext(extracted)?.traceId, span.spanContext().traceId);
    assert.equal(trace.getSpanContext(extracted)?.spanId, span.spanContext().spanId);
    assert.equal(propagation.getBaggage(extracted)?.getEntry(TENANT)?.value, "org_123");
    span.end();

    // Nothing to inject: no argument.
    assert.equal(injectRpcContext(telemetry, ROOT_CONTEXT), undefined);

    // Arguments that are not a context argument pass through untouched.
    const lookalikes: unknown[] = [
      { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
      { [RPC_CONTEXT_KEY]: { traceparent: 1 } },
      { [RPC_CONTEXT_KEY]: {}, extra: true },
      { [RPC_CONTEXT_KEY]: "traceparent" },
      null,
      [RPC_CONTEXT_KEY],
    ];
    for (const last of lookalikes) {
      const res = takeRpcContext(["payload", last]);
      assert.deepEqual(res.args, ["payload", last]);
      assert.equal(res.carrier, undefined);
    }
    assert.deepEqual(takeRpcContext([]), { args: [], carrier: undefined });
  } finally {
    await telemetry.shutdown();
  }
});
