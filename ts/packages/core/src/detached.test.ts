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

test("strict Go traceparent, tracestate, and baggage edge cases match Go byte for byte", () => {
  const T = "0af7651916cd43dd8448eb211c80319c";
  const S = "b7ad6b7169203331";

  // Strict v00 traceparent rejects flags >= 04, non-empty extra fields, ff version, uppercase hex, whitespace.
  for (const bad of [
    `traceparent=00-${T}-${S}-ff`,
    `traceparent=00-${T}-${S}-04`,
    `traceparent=00-${T}-${S}-01-ff`,
    `traceparent=00-${T}-${S}-01--`,
    `traceparent=ff-${T}-${S}-01`,
    `traceparent=+00-${T}-${S}-01`,
    `traceparent=00-${T}-${S}-01+`,
    `traceparent=00-${T.toUpperCase()}-${S}-01`,
    `traceparent=00-${T}-${S.toUpperCase()}-01`,
  ]) {
    assert.equal(parseCarrier(bad), undefined, bad);
    assert.throws(
      () => parseCarrierStrict(bad),
      (err: unknown) => err instanceof O11yError && err.code === "INVALID_CARRIER",
      bad,
    );
  }

  // v00 accepts flags 00..03 and an exact trailing "-" (empty 5th field, matching Go strings.Cut);
  // future versions 01..fe allow extra fields and mask flags to & 0x03.
  assert.equal(parseCarrierStrict(`traceparent=00-${T}-${S}-02`).traceparent, `00-${T}-${S}-02`);
  assert.equal(parseCarrierStrict(`traceparent=00-${T}-${S}-03`).traceparent, `00-${T}-${S}-03`);
  assert.equal(parseCarrierStrict(`traceparent=00-${T}-${S}-01-`).traceparent, `00-${T}-${S}-01`);
  assert.equal(parseCarrierStrict(`traceparent=01-${T}-${S}-ff-xyz`).traceparent, `00-${T}-${S}-03`);
  assert.equal(parseCarrierStrict(`traceparent=01-${T}-${S}-04-xyz`).traceparent, `00-${T}-${S}-00`);

  // captureContext formats flags as 2-digit lowercase hex masked to & 0x03 (never "0ff").
  const capturedMasked = captureContext(
    undefined,
    trace.setSpanContext(ROOT_CONTEXT, { traceId: T, spanId: S, traceFlags: 0xff, isRemote: true }),
  );
  assert.equal(capturedMasked.traceparent, `00-${T}-${S}-03`);

  // Tracestate > 512 chars survives without truncation.
  const ts615 = [
    `v0=${"a".repeat(150)}`,
    `v1=${"b".repeat(150)}`,
    `v2=${"c".repeat(150)}`,
    `v3=${"d".repeat(150)}`,
  ].join(",");
  assert.equal(ts615.length, 615);
  const longTsCarrier = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&tracestate=${encodeURIComponent(ts615)}`,
  );
  assert.equal(longTsCarrier.tracestate, ts615);
  assert.equal(carrierSpanContext(longTsCarrier)?.traceState?.serialize(), ts615);
  assert.equal(carrierSpanContext(longTsCarrier)?.traceState?.get("v2"), "c".repeat(150));

  // FullTraceState.set on a 32-entry tracestate prepends the new key and drops the rightmost entry.
  const ts32Raw = Array.from({ length: 32 }, (_, i) => `k${String(i).padStart(2, "0")}=v`).join(",");
  const ts32Carrier = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&tracestate=${encodeURIComponent(ts32Raw)}`,
  );
  const ts32 = carrierSpanContext(ts32Carrier)?.traceState;
  assert.ok(ts32 !== undefined);
  const ts33 = ts32.set("newk", "nv");
  const ts33Parts = ts33.serialize().split(",");
  assert.equal(ts33Parts.length, 32);
  assert.equal(ts33Parts[0], "newk=nv");
  assert.equal(ts33Parts[31], "k30=v");
  assert.equal(ts33.get("k31"), undefined);

  // Tracestate is all-or-nothing: invalid members, duplicate keys, non-OWS whitespace, or
  // whitespace-only members drop the entire tracestate.
  const badMemberTs = parseCarrierStrict(`traceparent=00-${T}-${S}-01&tracestate=a%3D1%2CBAD+KEY%3D2`);
  assert.equal(badMemberTs.tracestate, undefined);
  const dupKeyTs = parseCarrierStrict(`traceparent=00-${T}-${S}-01&tracestate=a%3D1%2Ca%3D2`);
  assert.equal(dupKeyTs.tracestate, undefined);
  for (const wsTs of ["a=1, ,b=2", "a=1, ", "a=1,\t,b=2", "a=1,\nb=2", "\na=1", "a=1\n", "a=1,\u00a0b=2"]) {
    const c = parseCarrierStrict(`traceparent=00-${T}-${S}-01&tracestate=${encodeURIComponent(wsTs)}`);
    assert.equal(c.tracestate, undefined, wsTs);
  }
  const owsTs = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&tracestate=${encodeURIComponent(" \ta=1\t , \tb=2\t ")}`,
  );
  assert.equal(owsTs.tracestate, "a=1,b=2");

  // Baggage rejects malformed percent-escapes, whitespace-only property segments, and non-OWS
  // whitespace (\n, \r, \u00a0) in property fields (matching Go otel/baggage parsePropertyFields).
  const badPropPct = parseCarrierStrict(`traceparent=00-${T}-${S}-01&baggage=a%3D1%3Bbad%3D%25zz%2Cb%3D2`);
  assert.equal(badPropPct.baggage, "b=2");
  for (const badWsProp of [
    "a=1; ,b=2",
    "a=1;p=\nx,b=2",
    "a=1;p=\rx,b=2",
    "a=1;\np=x,b=2",
    "a=1;p=x\n,b=2",
    "a=1;\u00a0p=x,b=2",
  ]) {
    const c = parseCarrierStrict(`traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(badWsProp)}`);
    assert.equal(c.baggage, "b=2", badWsProp);
  }
  // Member key/value trimming matches Go v1.47 baggage.go strings.TrimSpace (accepting OWS and \n).
  for (const okMemberWs of ["\na=1,b=2", "a=\n1,b=2", " \ta \t = \t 1 \t ; \t p \t = \t x \t ,b=2"]) {
    const c = parseCarrierStrict(`traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(okMemberWs)}`);
    assert.equal(c.baggage, okMemberWs, okMemberWs);
  }

  // Baggage canonical identity preserves raw non-empty property text verbatim (matching Go Member.String()).
  for (const [input, want] of [
    ["a=1;p=1,a=1;p=%31,!!", "a=1;p=%31"],
    ["a=1;p=%31,b=2,a=1;p=1,broken", "b=2,a=1;p=1"],
    ["a=1;p=x ,a=1;p=x,!!", "a=1;p=x"],
    ["a=1;p=x,a=1; p=x,!!", "a=1; p=x"],
    ["a=1;p=1;q=2,a=1;p=1;;q=2,!!", "a=1;p=1;q=2"],
  ] as const) {
    const c = parseCarrierStrict(`traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(input)}`);
    assert.equal(c.baggage, want, input);
  }

  // Property containing many %FF escapes keeps raw 3-byte %FF byte accounting (not 9-byte %EF%BF%BD).
  const bigPropBag = `a=1;p=${"%FF".repeat(2700)},b=2`;
  assert.equal(bigPropBag.length, 8110);
  const bigPropCarrier = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(bigPropBag)}`,
  );
  assert.equal(bigPropCarrier.baggage, bigPropBag);

  // Baggage decodes invalid/truncated UTF-8 per byte (matching Go utf8.DecodeRune, NOT WHATWG TextDecoder):
  // %E2%82 decodes to TWO U+FFFD (18 canonical bytes: %EF%BF%BD%EF%BF%BD), not one.
  const invalidUtf8 = parseCarrierStrict(`traceparent=00-${T}-${S}-01&baggage=a%3D%25FF%2Cb%3D2`);
  assert.equal(invalidUtf8.baggage, "a=%FF,b=2");
  const { context: restoredCtx } = startLinkedSpan(undefined, invalidUtf8, "utf8-job");
  assert.equal(propagation.getBaggage(restoredCtx)?.getEntry("a")?.value, "\uFFFD");
  assert.equal(propagation.getBaggage(restoredCtx)?.getEntry("b")?.value, "2");

  for (const [input, want] of [
    ["a=%E2%82,a=%EF%BF%BD,broken", "a=%EF%BF%BD"],
    ["a=%E2%82,a=%EF%BF%BD%EF%BF%BD,broken", "a=%E2%82"],
    ["a=%F0%90%80,a=%EF%BF%BD%EF%BF%BD%EF%BF%BD,broken", "a=%F0%90%80"],
    ["a=%ED%A0%80,a=%EF%BF%BD%EF%BF%BD%EF%BF%BD,broken", "a=%ED%A0%80"],
    ["a=%C0%AF,a=%EF%BF%BD%EF%BF%BD,broken", "a=%C0%AF"],
    ["a=%E0%80%AF,a=%EF%BF%BD%EF%BF%BD%EF%BF%BD,broken", "a=%E0%80%AF"],
  ] as const) {
    const c = parseCarrierStrict(`traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(input)}`);
    assert.equal(c.baggage, want, input);
  }

  // Exact 8192-byte canonical accounting for %E2%82 (18 bytes each -> 2 + 455*18 = 8192 drops ,b=2;
  // 2 + 454*18 + 4 = 8178 keeps ,b=2).
  const truncExact = `a=${"%E2%82".repeat(455)},b=2`;
  const truncExactCarrier = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(truncExact)}`,
  );
  assert.equal(truncExactCarrier.baggage, `a=${"%E2%82".repeat(455)}`);
  const truncFits = `a=${"%E2%82".repeat(454)},b=2`;
  const truncFitsCarrier = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(truncFits)}`,
  );
  assert.equal(truncFitsCarrier.baggage, truncFits);

  // Baggage stops (breaks) at 64 members so a 65th duplicate key does NOT overwrite k00.
  const members65: string[] = [];
  for (let i = 0; i < 64; i++)
    members65.push(`k${String(i).padStart(2, "0")}=v${String(i).padStart(2, "0")}`);
  members65.push("k00=OVERWRITE");
  const capped = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent(members65.join(","))}`,
  );
  assert.equal(capped.baggage?.startsWith("k00=v00,"), true);
  assert.equal(capped.baggage?.includes("OVERWRITE"), false);
  const { context: cappedCtx } = startLinkedSpan(undefined, capped, "capped-job");
  assert.equal(propagation.getBaggage(cappedCtx)?.getEntry("k00")?.value, "v00");

  // Go strings.TrimSpace strips U+0085 (NEL) on baggage key/value and does NOT strip U+FEFF (BOM).
  const nelCarrier = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent("\u0085a=1\u0085")}`,
  );
  assert.equal(nelCarrier.baggage, "\u0085a=1\u0085");
  const { context: nelCtx } = startLinkedSpan(undefined, nelCarrier, "nel-job");
  assert.equal(propagation.getBaggage(nelCtx)?.getEntry("a")?.value, "1");

  const bomCarrier = parseCarrierStrict(
    `traceparent=00-${T}-${S}-01&baggage=${encodeURIComponent("\uFEFFa=1,b=2")}`,
  );
  assert.equal(bomCarrier.baggage, "b=2");

  // Go checks raw query-unescaped byte length (<= 8192) before U+FFFD expansion:
  // "a=1," (4 bytes) + 8188 raw 0xFF bytes = 8192 raw bytes -> keeps "a=1" instead of rejecting as > 8192.
  const rawMax = `traceparent=00-${T}-${S}-01&baggage=a%3D1%2C${"%FF".repeat(8188)}`;
  assert.equal(parseCarrierStrict(rawMax).baggage, "a=1");
  const rawOver = `traceparent=00-${T}-${S}-01&baggage=a%3D1%2C${"%FF".repeat(8189)}`;
  assert.equal(parseCarrierStrict(rawOver).baggage, undefined);
});
