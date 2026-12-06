import assert from "node:assert/strict";
import { test } from "node:test";
import { captureContext, serializeCarrier } from "@libo11y/core";
import { attachQueueCarrier, batchQueueMessages, DEFAULT_CARRIER_FIELD } from "@libo11y/core/edge";
import { createRecorder } from "@libo11y/test";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import {
  enrichDurableObjectSpan,
  traceAlarm,
  traceDurableObjectCall,
  traceDurableObjectMethod,
  traceDurableObjectMethods,
  traceDurableObjectStub,
  traceQueueBatch,
  traceScheduled,
} from "./adapters.ts";

test("enrichDurableObjectSpan adds o11y.durable_object.class without opening a duplicate span", async () => {
  const rec = await createRecorder();
  try {
    const tracer = rec.telemetry.tracerProvider.getTracer("app");
    tracer.startActiveSpan("existing", (span) => {
      enrichDurableObjectSpan(span, "ChannelObject");
      span.end();
    });
    // Undefined span is a safe no-op.
    enrichDurableObjectSpan(undefined, "ChannelObject");

    assert.equal(rec.spans().length, 1);
    assert.equal(rec.spans()[0]?.name, "existing");
    assert.equal(rec.spans()[0]?.attributes["o11y.durable_object.class"], "ChannelObject");
  } finally {
    await rec.shutdown();
  }
});

test("traceDurableObjectMethod and traceDurableObjectMethods emit semconv 1.41.0 SERVER spans", async () => {
  const rec = await createRecorder();
  try {
    const target = {
      prefix: "hi",
      greet(name: string): string {
        return `${this.prefix} ${name}`;
      },
      async fail(): Promise<void> {
        throw new RangeError("boom");
      },
      tag: 42,
    };

    const wrapped = traceDurableObjectMethods("RoomObject", target, { telemetry: rec.telemetry });
    assert.equal(wrapped.tag, 42);
    assert.equal(wrapped.greet("world"), "hi world");
    await assert.rejects(() => wrapped.fail(), RangeError);

    const standalone = traceDurableObjectMethod("RoomObject", "ping", async () => "pong", {
      telemetry: rec.telemetry,
    });
    assert.equal(await standalone(), "pong");

    const spans = rec.spans();
    assert.equal(spans.length, 3);

    const [greet, fail, ping] = spans;
    assert.equal(greet?.name, "RoomObject/greet");
    assert.equal(greet?.kind, SpanKind.SERVER);
    assert.equal(greet?.instrumentationScope.name, "@libo11y/workers");
    assert.equal(greet?.attributes["rpc.system.name"], "cloudflare_durable_object");
    assert.equal(greet?.attributes["rpc.method"], "RoomObject/greet");
    assert.equal(greet?.attributes["o11y.durable_object.class"], "RoomObject");
    assert.equal(greet?.attributes["rpc.service"], undefined);
    assert.equal(greet?.attributes["rpc.system"], undefined);

    assert.equal(fail?.name, "RoomObject/fail");
    assert.equal(fail?.status.code, SpanStatusCode.ERROR);
    assert.equal(fail?.attributes["error.type"], "RangeError");
    assert.equal(fail?.events[0]?.name, "exception");

    assert.equal(ping?.name, "RoomObject/ping");
    assert.equal(ping?.kind, SpanKind.SERVER);
  } finally {
    await rec.shutdown();
  }
});

test("traceDurableObjectCall and traceDurableObjectStub emit CLIENT spans and inject traceparent on fetch", async () => {
  const rec = await createRecorder();
  try {
    let seenTraceparent: string | null = null;
    const rawStub = {
      id: "do-1",
      async increment(by: number): Promise<number> {
        return by + 1;
      },
      async fetch(request: Request): Promise<Response> {
        seenTraceparent = request.headers.get("traceparent");
        return new Response("ok");
      },
    };

    const stub = traceDurableObjectStub("CounterObject", rawStub, { telemetry: rec.telemetry });
    // Returning a stub from an async function must never treat it as a thenable, and
    // Object.prototype / JSON inspection must never open CLIENT spans.
    const resolvedStub = await Promise.resolve(stub);
    assert.equal(resolvedStub.id, "do-1");
    assert.equal(typeof resolvedStub.toString(), "string");
    assert.equal(resolvedStub.valueOf(), resolvedStub);
    assert.equal(Object.hasOwn(resolvedStub, "id"), true);
    assert.equal(Object.hasOwn(resolvedStub, "id"), true);
    assert.equal(resolvedStub.constructor, Object);
    assert.equal(JSON.stringify(resolvedStub), '{"id":"do-1"}');
    assert.equal(rec.spans().length, 0, "passthrough Object.prototype and JSON access emit no spans");

    const val = await resolvedStub.increment(5);
    assert.equal(val, 6);

    const res = await resolvedStub.fetch(new Request("https://counter.internal/inc"));
    assert.equal(await res.text(), "ok");

    const direct = await traceDurableObjectCall("CounterObject", "reset", async () => true, {
      telemetry: rec.telemetry,
    });
    assert.equal(direct, true);

    const [incSpan, fetchSpan, resetSpan] = rec.spans();
    assert.equal(incSpan?.name, "CounterObject/increment");
    assert.equal(incSpan?.kind, SpanKind.CLIENT);
    assert.equal(incSpan?.attributes["rpc.system.name"], "cloudflare_durable_object");
    assert.equal(incSpan?.attributes["rpc.method"], "CounterObject/increment");
    assert.equal(incSpan?.attributes["o11y.durable_object.class"], "CounterObject");

    assert.equal(fetchSpan?.name, "CounterObject/fetch");
    assert.equal(fetchSpan?.kind, SpanKind.CLIENT);
    assert.equal(
      seenTraceparent,
      `00-${fetchSpan?.spanContext().traceId}-${fetchSpan?.spanContext().spanId}-01`,
    );

    assert.equal(resetSpan?.name, "CounterObject/reset");
    assert.equal(resetSpan?.kind, SpanKind.CLIENT);
  } finally {
    await rec.shutdown();
  }
});

test("traceAlarm emits a root SERVER span with deduplicated detached Carrier links", async () => {
  const rec = await createRecorder();
  try {
    const tracer = rec.telemetry.tracerProvider.getTracer("origin");
    const c1 = tracer.startActiveSpan("origin.1", (s) => {
      const c = captureContext(rec.telemetry);
      s.end();
      return c;
    });
    const c2 = tracer.startActiveSpan("origin.2", (s) => {
      const c = captureContext(rec.telemetry);
      s.end();
      return c;
    });

    // Even when invoked inside an active span, alarm starts a new root linked to carriers.
    await tracer.startActiveSpan("ambient", async (ambient) => {
      await traceAlarm("ChannelObject", "drainOutbox", async () => {}, {
        telemetry: rec.telemetry,
        carriers: [c1, c2, c1, undefined],
      });
      ambient.end();
    });

    const alarm = rec.spans().find((s) => s.name === "ChannelObject alarm drainOutbox");
    assert.ok(alarm);
    assert.equal(alarm.kind, SpanKind.SERVER);
    assert.equal(alarm.parentSpanContext, undefined, "alarm is a root span");
    assert.equal(alarm.attributes["o11y.durable_object.class"], "ChannelObject");
    assert.equal(alarm.attributes["faas.trigger"], "timer");
    assert.equal(alarm.links.length, 2, "duplicate carrier deduplicated");
  } finally {
    await rec.shutdown();
  }
});

test("traceScheduled emits a root SERVER span with cron, job name, and faas.time", async () => {
  const rec = await createRecorder();
  try {
    const scheduledTime = Date.UTC(2026, 11, 6, 12, 0, 0);
    await traceScheduled({ cron: "0 * * * *", scheduledTime }, async () => {}, {
      telemetry: rec.telemetry,
      job: "reconcile",
    });
    await traceScheduled("*/5 * * * *", () => "sync-ok", { telemetry: rec.telemetry });

    const [first, second] = rec.spans();
    assert.equal(first?.name, "scheduled reconcile");
    assert.equal(first?.kind, SpanKind.SERVER);
    assert.equal(first?.attributes["faas.trigger"], "timer");
    assert.equal(first?.attributes["faas.cron"], "0 * * * *");
    assert.equal(first?.attributes["faas.time"], "2026-12-06T12:00:00.000Z");

    assert.equal(second?.name, "scheduled */5 * * * *");
    assert.equal(second?.kind, SpanKind.SERVER);
    assert.equal(second?.attributes["faas.cron"], "*/5 * * * *");
    assert.equal(second?.attributes["faas.time"], undefined);
  } finally {
    await rec.shutdown();
  }
});

test("traceQueueBatch links extracted _o11y Carriers, omits missing origins, and respects size limits", async () => {
  const rec = await createRecorder();
  try {
    const tracer = rec.telemetry.tracerProvider.getTracer("origin");
    const c1 = tracer.startActiveSpan("write.1", (s) => {
      const c = captureContext(rec.telemetry);
      s.end();
      return c;
    });
    const c2 = tracer.startActiveSpan("write.2", (s) => {
      const c = captureContext(rec.telemetry);
      s.end();
      return c;
    });

    const msg1 = attachQueueCarrier({ type: "created", id: "1" }, c1);
    const msg2 = attachQueueCarrier({ type: "created", id: "2" }, c2);
    const msgDup = attachQueueCarrier({ type: "created", id: "3" }, c1);
    const preDeploy = { type: "created", id: "legacy" }; // No _o11y carrier!

    // Size-limit omission: carrier is omitted rather than exceeding maxBytes.
    const oversized = attachQueueCarrier({ type: "big", pad: "a".repeat(200) }, c1, { maxBytes: 220 });
    assert.equal(oversized[DEFAULT_CARRIER_FIELD], undefined);

    // Byte-aware batching keeps every batch under maxBytes.
    const batches = batchQueueMessages([msg1, msg2, msgDup, preDeploy], { maxMessages: 10, maxBytes: 300 });
    assert.ok(batches.length >= 2);

    await traceQueueBatch(
      {
        queue: "projection",
        messages: [
          { id: "m1", body: msg1 },
          { id: "m2", body: msg2 },
          { id: "m3", body: msgDup },
          { id: "m4", body: preDeploy },
          { id: "m5", body: { [DEFAULT_CARRIER_FIELD]: "not-a-valid-carrier" } },
        ],
      },
      async () => {
        assert.ok(trace.getActiveSpan(), "consumer span is active");
      },
      { telemetry: rec.telemetry },
    );

    // Pre-deploy-only batch produces zero links (never substituting consumer span).
    await traceQueueBatch(
      { queue: "projection", messages: [{ id: "m6", body: preDeploy }] },
      async () => {},
      { telemetry: rec.telemetry },
    );

    const consumerSpans = rec.spans().filter((s) => s.name === "process projection");
    assert.equal(consumerSpans.length, 2);

    const [mixed, legacyOnly] = consumerSpans;
    assert.equal(mixed?.kind, SpanKind.CONSUMER);
    assert.equal(mixed?.attributes["messaging.system"], "cloudflare_queues");
    assert.equal(mixed?.attributes["messaging.operation.type"], "process");
    assert.equal(mixed?.attributes["messaging.operation.name"], "process");
    assert.equal(mixed?.attributes["messaging.destination.name"], "projection");
    assert.equal(mixed?.attributes["messaging.batch.message_count"], 5);
    assert.equal(mixed?.attributes["faas.trigger"], "pubsub");
    assert.equal(mixed?.links.length, 2, "two unique valid origin carriers");
    assert.equal(
      `00-${mixed?.links[0]?.context.traceId}-${mixed?.links[0]?.context.spanId}-01`,
      c1.traceparent,
    );
    assert.equal(
      `00-${mixed?.links[1]?.context.traceId}-${mixed?.links[1]?.context.spanId}-01`,
      c2.traceparent,
    );
    assert.ok(serializeCarrier(c1).includes("traceparent="));

    assert.equal(legacyOnly?.links.length, 0, "messages without origin carrier produce zero links");
  } finally {
    await rec.shutdown();
  }
});
