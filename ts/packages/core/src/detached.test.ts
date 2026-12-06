import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  propagation,
  ROOT_CONTEXT,
  type SpanContext,
  SpanKind,
  type TextMapPropagator,
  type TraceState,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CBaggagePropagator } from "@opentelemetry/core";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import {
  type Carrier,
  captureContext,
  carrierSpanContext,
  isZeroCarrier,
  linksFromCarriers,
  MAX_CARRIER_BYTES,
  parseCarrier,
  parseCarrierStrict,
  serializeCarrier,
  startLinkedSpan,
  ZERO_CARRIER,
} from "./detached.ts";
import { O11yError } from "./errors.ts";
import { seams } from "./internal/seams.ts";
import { createTelemetryWith, type Telemetry } from "./telemetry.ts";
import { createTestPlatform } from "./testing.ts";
import { CORE_SCOPE } from "./violations.ts";

function makePlatform(env: Record<string, string | undefined> = {}) {
  return createTestPlatform({
    contextManager: () => new AsyncLocalStorageContextManager(),
    env: () => env,
  });
}

interface EncodeVector {
  readonly name: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly trace_flags: number;
  readonly tracestate: string;
  readonly baggage: string;
  readonly want_text: string;
  readonly want_zero: boolean;
  readonly want_traceparent: string;
  readonly want_tracestate: string;
  readonly want_baggage: string;
}

interface ParseVector {
  readonly name: string;
  readonly in: string;
  readonly want_error: boolean;
  readonly want_zero: boolean;
  readonly want_text: string;
  readonly want_traceparent: string;
  readonly want_tracestate: string;
  readonly want_baggage: string;
  readonly want_trace_id: string;
  readonly want_span_id: string;
  readonly want_trace_flags: number;
}

interface VectorFile {
  readonly max_bytes: number;
  readonly encode_cases: readonly EncodeVector[];
  readonly parse_cases: readonly ParseVector[];
}

const VECTORS_PATH = resolve(import.meta.dirname, "../../../../conformance/vectors/detached-carrier.json");
const VECTORS = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as VectorFile;

function rawTraceState(serialized: string): TraceState {
  const ts: TraceState = {
    set: () => ts,
    unset: () => ts,
    get: () => undefined,
    serialize: () => serialized,
  };
  return ts;
}

function rawBaggagePropagator(bag: string): TextMapPropagator {
  return {
    inject(_ctx, carrier, setter) {
      if (bag !== "") setter.set(carrier, "baggage", bag);
    },
    extract: (ctx) => ctx,
    fields: () => ["baggage"],
  };
}

test("conformance vectors: max_bytes matches MAX_CARRIER_BYTES", () => {
  assert.equal(MAX_CARRIER_BYTES, VECTORS.max_bytes);
});

test("conformance vectors: every encode_case matches Go byte for byte", () => {
  for (const tc of VECTORS.encode_cases) {
    let ctx = ROOT_CONTEXT;
    if (tc.trace_id !== "" && tc.span_id !== "") {
      const sc: SpanContext = {
        traceId: tc.trace_id,
        spanId: tc.span_id,
        traceFlags: tc.trace_flags,
        isRemote: true,
        ...(tc.tracestate !== "" ? { traceState: rawTraceState(tc.tracestate) } : {}),
      };
      ctx = trace.setSpanContext(ROOT_CONTEXT, sc);
    }
    // Use a minimal Telemetry stub whose propagator injects the raw vector baggage string.
    const telemetry = { propagator: rawBaggagePropagator(tc.baggage) } as Telemetry;
    const carrier = captureContext(telemetry, ctx);
    assert.equal(isZeroCarrier(carrier), tc.want_zero, tc.name);
    assert.equal(serializeCarrier(carrier), tc.want_text, tc.name);
    assert.equal(carrier.traceparent, tc.want_traceparent, tc.name);
    assert.equal(carrier.tracestate ?? "", tc.want_tracestate, tc.name);
    assert.equal(carrier.baggage ?? "", tc.want_baggage, tc.name);
  }
});

test("conformance vectors: every parse_case matches Go byte for byte", () => {
  for (const tc of VECTORS.parse_cases) {
    if (tc.want_error) {
      assert.equal(parseCarrier(tc.in), undefined, tc.name);
      assert.throws(
        () => parseCarrierStrict(tc.in),
        (err: unknown) => err instanceof O11yError && err.code === "INVALID_CARRIER",
        tc.name,
      );
      continue;
    }
    const carrier = parseCarrierStrict(tc.in);
    assert.deepEqual(parseCarrier(tc.in), carrier, tc.name);
    assert.equal(isZeroCarrier(carrier), tc.want_zero, tc.name);
    assert.equal(serializeCarrier(carrier), tc.want_text, tc.name);
    assert.equal(carrier.traceparent, tc.want_traceparent, tc.name);
    assert.equal(carrier.tracestate ?? "", tc.want_tracestate, tc.name);
    assert.equal(carrier.baggage ?? "", tc.want_baggage, tc.name);
    const sc = carrierSpanContext(carrier);
    if (tc.want_zero) {
      assert.equal(sc, undefined, tc.name);
    } else {
      assert.ok(sc !== undefined, tc.name);
      assert.equal(sc.traceId, tc.want_trace_id, tc.name);
      assert.equal(sc.spanId, tc.want_span_id, tc.name);
      assert.equal(sc.traceFlags, tc.want_trace_flags, tc.name);
      assert.equal(sc.isRemote, true, tc.name);
    }
  }
});

test("captureContext uses W3C traceparent independently of configured propagator and applies baggage egress filter", async (t) => {
  const prevEgress = seams.baggageEgress;
  seams.baggageEgress = (key) => key !== "session";
  t.after(() => {
    seams.baggageEgress = prevEgress;
  });

  const exporter = new InMemorySpanExporter();
  const telemetry = await createTelemetryWith(
    {
      serviceName: "detached-test",
      environment: "test",
      hermetic: true,
      console: false,
      runtimeMetrics: false,
      spanProcessor: new SimpleSpanProcessor({ exporter }),
      // Configure baggage-only propagator (no W3CTraceContextPropagator!) to verify traceparent
      // is still captured independently via W3CTraceContextPropagator.
      propagators: [new W3CBaggagePropagator()],
    },
    makePlatform(),
  );
  try {
    const span = telemetry.tracerProvider.getTracer("app").startSpan("origin");
    const bag = propagation.createBaggage({
      tenant: { value: "acme" },
      session: { value: "secret-1" },
    });
    const ctx = propagation.setBaggage(trace.setSpan(ROOT_CONTEXT, span), bag);
    const carrier = captureContext(telemetry, ctx);
    span.end();

    assert.equal(isZeroCarrier(carrier), false);
    const text = serializeCarrier(carrier);
    assert.ok(text.includes("traceparent=00-"));
    assert.ok(text.includes("tenant%3Dacme"));
    assert.ok(!text.includes("session"));

    const restored = parseCarrierStrict(text);
    const sc = carrierSpanContext(restored);
    assert.equal(sc?.traceId, span.spanContext().traceId);
    assert.equal(sc?.spanId, span.spanContext().spanId);
  } finally {
    await telemetry.shutdown();
  }
});

test("captureContext returns ZERO_CARRIER when telemetry is disabled via OTEL_SDK_DISABLED", async () => {
  const telemetry = await createTelemetryWith(
    {
      serviceName: "disabled-test",
      environment: "test",
      console: false,
      runtimeMetrics: false,
    },
    makePlatform({ OTEL_SDK_DISABLED: "true" }),
  );
  try {
    const sc: SpanContext = {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      traceFlags: 1,
      isRemote: true,
    };
    const ctx = trace.setSpanContext(ROOT_CONTEXT, sc);
    const carrier = captureContext(telemetry, ctx);
    assert.equal(isZeroCarrier(carrier), true);
    assert.equal(serializeCarrier(carrier), "");
  } finally {
    await telemetry.shutdown();
  }
});

test("startLinkedSpan preserves caller ambient baggage, merges carrier baggage, strips active span, and links", async () => {
  const exporter = new InMemorySpanExporter();
  const telemetry = await createTelemetryWith(
    {
      serviceName: "linked-test",
      environment: "test",
      hermetic: true,
      console: false,
      runtimeMetrics: false,
      spanProcessor: new SimpleSpanProcessor({ exporter }),
    },
    makePlatform(),
  );
  try {
    const tracer = telemetry.tracerProvider.getTracer("app");
    const origin = tracer.startSpan("request");
    const originBag = propagation.createBaggage({
      tenant: { value: "acme" },
      region: { value: "eu" },
    });
    const carrier = captureContext(
      telemetry,
      propagation.setBaggage(trace.setSpan(ROOT_CONTEXT, origin), originBag),
    );
    origin.end();

    // Caller runs inside its own span with its own ambient baggage.
    const loop = tracer.startSpan("worker-loop");
    const callerBag = propagation.createBaggage({
      worker: { value: "pool-1" },
      region: { value: "us" },
    });
    const callerCtx = propagation.setBaggage(trace.setSpan(ROOT_CONTEXT, loop), callerBag);

    const { context: jobCtx, span: job } = startLinkedSpan(telemetry, carrier, "send-email", {
      context: callerCtx,
      kind: SpanKind.CONSUMER,
      attributes: { "job.id": "42" },
    });
    job.end();
    loop.end();

    const mergedBag = propagation.getBaggage(jobCtx);
    assert.equal(mergedBag?.getEntry("tenant")?.value, "acme");
    assert.equal(mergedBag?.getEntry("region")?.value, "eu", "carrier baggage replaces matching caller key");
    assert.equal(mergedBag?.getEntry("worker")?.value, "pool-1", "caller ambient baggage is preserved");

    const finished = exporter.getFinishedSpans();
    const jobSpan = finished.find((s) => s.name === "send-email");
    assert.ok(jobSpan !== undefined);
    assert.equal(jobSpan.parentSpanContext, undefined, "detached span is a new root");
    assert.notEqual(jobSpan.spanContext().traceId, origin.spanContext().traceId);
    assert.notEqual(jobSpan.spanContext().traceId, loop.spanContext().traceId);
    assert.equal(jobSpan.kind, SpanKind.CONSUMER);
    assert.equal(jobSpan.attributes["job.id"], "42");
    assert.equal(jobSpan.instrumentationScope.name, CORE_SCOPE);
    assert.equal(jobSpan.links.length, 1);
    assert.equal(jobSpan.links[0]?.context.traceId, origin.spanContext().traceId);
    assert.equal(jobSpan.links[0]?.context.spanId, origin.spanContext().spanId);
  } finally {
    await telemetry.shutdown();
  }
});

test("startLinkedSpan with zero carrier starts unlinked root and strips active span even on disabled telemetry", async () => {
  const exporter = new InMemorySpanExporter();
  const telemetry = await createTelemetryWith(
    {
      serviceName: "unlinked-test",
      environment: "test",
      hermetic: true,
      console: false,
      runtimeMetrics: false,
      spanProcessor: new SimpleSpanProcessor({ exporter }),
    },
    makePlatform(),
  );
  try {
    const { span } = startLinkedSpan(telemetry, ZERO_CARRIER, "unlinked-job");
    span.end();
    const got = exporter.getFinishedSpans().find((s) => s.name === "unlinked-job");
    assert.ok(got !== undefined);
    assert.equal(got.parentSpanContext, undefined);
    assert.deepEqual(got.links, []);
  } finally {
    await telemetry.shutdown();
  }

  // Disabled telemetry uses a no-op tracer: active parent span must still be stripped from jobCtx.
  const disabled = await createTelemetryWith(
    { serviceName: "disabled-linked", environment: "test", console: false, runtimeMetrics: false },
    makePlatform({ OTEL_SDK_DISABLED: "true" }),
  );
  try {
    const sc: SpanContext = {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      traceFlags: 1,
      isRemote: true,
    };
    const callerCtx = trace.setSpanContext(ROOT_CONTEXT, sc);
    const { context: jobCtx } = startLinkedSpan(disabled, ZERO_CARRIER, "detached", { context: callerCtx });
    assert.equal(trace.getSpanContext(jobCtx)?.traceId, "00000000000000000000000000000000");
  } finally {
    await disabled.shutdown();
  }
});

test("linksFromCarriers extracts valid SpanContexts deduplicated by traceId:spanId in first-seen order", () => {
  const c1: Carrier = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" };
  const c2: Carrier = { traceparent: "00-11111111111111111111111111111111-2222222222222222-01" };
  const c1Dup: Carrier = {
    traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00",
    tracestate: "vendor=different",
  };
  const c3SameTraceDiffSpan: Carrier = {
    traceparent: "00-0af7651916cd43dd8448eb211c80319c-3333333333333333-01",
  };
  const invalid: Carrier = { traceparent: "00-bad" };

  const links = linksFromCarriers([
    undefined,
    null,
    ZERO_CARRIER,
    invalid,
    c1,
    c2,
    c1Dup,
    c3SameTraceDiffSpan,
  ]);
  assert.deepEqual(
    links.map((l) => `${l.context.traceId}:${l.context.spanId}:${l.context.traceFlags}`),
    [
      "0af7651916cd43dd8448eb211c80319c:b7ad6b7169203331:1",
      "11111111111111111111111111111111:2222222222222222:1",
      "0af7651916cd43dd8448eb211c80319c:3333333333333333:1",
    ],
  );
});

test("parseCarrier handles nullish and empty input cleanly and keeps Go baggage edge cases", () => {
  assert.deepEqual(parseCarrier(undefined), ZERO_CARRIER);
  assert.deepEqual(parseCarrier(null), ZERO_CARRIER);
  assert.deepEqual(parseCarrier(""), ZERO_CARRIER);
  assert.deepEqual(parseCarrierStrict(undefined), ZERO_CARRIER);
  assert.deepEqual(parseCarrierStrict(""), ZERO_CARRIER);

  // Semicolon separator in query string is rejected as in Go net/url.ParseQuery.
  assert.equal(
    parseCarrier("traceparent=00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01;a=1"),
    undefined,
  );

  // Property with trailing space, spaces around members, and empty segments alongside malformed member.
  const base = "traceparent=00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  const parsed = parseCarrierStrict(`${base}&baggage=a%3D1%3Bp+%2C%3D%3D%3D%2Cb%3D2`);
  assert.equal(parsed.baggage, "a=1;p ,b=2");
});
