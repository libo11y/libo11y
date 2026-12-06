/**
 * Server and Cloudflare Workers Effect combinators tests covering:
 * - captureContext & withLinkedContext (detached Carrier, baggage merge across async steps,
 *   deduplicated multi-carrier span links, DisablePropagation skipping)
 * - linkCarriers (dynamic links attached inside an active span)
 * - traceDurableObjectMethods, traceDurableObjectCall, traceDurableObjectStub (including dual
 *   Effect/Stream preservation), enrichDurableObjectRpc (no duplicate span)
 * - withAlarmSpan (SpanKind.SERVER timer root + links), withCronSpan (SpanKind.SERVER + faas.time),
 *   withQueueBatchSpan (SpanKind.CONSUMER + _o11y carrier extraction, deduplication, origin
 *   invariant, messaging.batch.message_count, onBatchCount callback).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import { type Carrier, isZeroCarrier, serializeCarrier } from "@libo11y/core";
import { attachQueueCarrier } from "@libo11y/core/edge";
import { ATTR_DURABLE_OBJECT_CLASS } from "@libo11y/spec";
import { createRecorder, type Recorder } from "@libo11y/test";
import { context as otelContext, propagation as otelPropagation, SpanKind } from "@opentelemetry/api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import {
  captureContext,
  enrichDurableObjectRpc,
  layer,
  linkCarriers,
  traceDurableObjectCall,
  traceDurableObjectMethods,
  traceDurableObjectStub,
  withAlarmSpan,
  withCronSpan,
  withLinkedContext,
  withQueueBatchSpan,
} from "./index.ts";

async function withRecorder(fn: (rec: Recorder) => Promise<void>): Promise<void> {
  const rec = await createRecorder();
  try {
    await fn(rec);
  } finally {
    await rec.shutdown();
  }
}

test("captureContext captures active Effect span and baggage, skips DisablePropagation, and withLinkedContext merges baggage across async steps", () =>
  withRecorder(async (rec) => {
    const bag = otelPropagation.createBaggage({
      "tenant.id": { value: "t-1" },
      shared: { value: "from-origin" },
    });

    const captured = await otelContext.with(otelPropagation.setBaggage(otelContext.active(), bag), () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fromOuter = yield* captureContext;
          const fromDisabled = yield* captureContext.pipe(
            Effect.withSpan("disabled.inner", {
              annotations: Context.make(Tracer.DisablePropagation, true),
            }),
          );
          return { fromOuter, fromDisabled };
        }).pipe(Effect.withSpan("origin.request"), Effect.provide(layer(rec.telemetry))),
      ),
    );

    assert.equal(isZeroCarrier(captured.fromOuter), false);
    assert.deepEqual(captured.fromDisabled, captured.fromOuter);
    assert.ok(captured.fromOuter.baggage?.includes("tenant.id=t-1"));

    // Outside any span: ZERO_CARRIER.
    const empty = await Effect.runPromise(captureContext.pipe(Effect.provide(layer(rec.telemetry))));
    assert.equal(isZeroCarrier(empty), true);

    // Run withLinkedContext under an unrelated caller span and ambient baggage.
    const callerBag = otelPropagation.createBaggage({
      caller: { value: "keep-me" },
      shared: { value: "from-caller" },
    });
    const observedBaggage = await otelContext.with(
      otelPropagation.setBaggage(otelContext.active(), callerBag),
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* Effect.sleep("5 millis");
            const activeBag = otelPropagation.getBaggage(otelContext.active());
            return {
              caller: activeBag?.getEntry("caller")?.value,
              tenant: activeBag?.getEntry("tenant.id")?.value,
              shared: activeBag?.getEntry("shared")?.value,
            };
          }).pipe(
            withLinkedContext([captured.fromOuter, captured.fromOuter, undefined], "async.job"),
            Effect.withSpan("unrelated.caller"),
            Effect.provide(layer(rec.telemetry)),
          ),
        ),
    );

    assert.deepEqual(observedBaggage, {
      caller: "keep-me",
      tenant: "t-1",
      shared: "from-origin",
    });

    const originSpan = rec.spans().find((s) => s.name === "origin.request");
    const jobSpan = rec.spans().find((s) => s.name === "async.job");
    assert.ok(originSpan && jobSpan);
    assert.equal(jobSpan.parentSpanContext, undefined, "withLinkedContext must start a root span");
    assert.equal(jobSpan.links.length, 1, "duplicate carriers must be deduplicated");
    assert.equal(jobSpan.links[0]?.context.traceId, originSpan.spanContext().traceId);
    assert.equal(jobSpan.links[0]?.context.spanId, originSpan.spanContext().spanId);
  }));

test("traceDurableObjectMethods, traceDurableObjectCall, traceDurableObjectStub (including dual Effect/Stream), and enrichDurableObjectRpc", () =>
  withRecorder(async (rec) => {
    // 1. Server-side DO methods.
    const methods = traceDurableObjectMethods("ChannelObject", {
      version: 1,
      send(msg: string) {
        return Effect.succeed(`sent:${msg}`);
      },
    });
    assert.equal(methods.version, 1);
    const sentRes = await Effect.runPromise(methods.send("hi").pipe(Effect.provide(layer(rec.telemetry))));
    assert.equal(sentRes, "sent:hi");

    const serverSpan = rec.spans().find((s) => s.name === "ChannelObject/send" && s.kind === SpanKind.SERVER);
    assert.ok(serverSpan !== undefined);
    assert.equal(serverSpan.attributes["rpc.system.name"], "cloudflare_durable_object");
    assert.equal(serverSpan.attributes["rpc.method"], "ChannelObject/send");
    assert.equal(serverSpan.attributes[ATTR_DURABLE_OBJECT_CLASS], "ChannelObject");
    assert.equal(serverSpan.attributes["rpc.service"], undefined, "must never set rpc.service");

    // 2. Caller-side DO call combinator.
    await Effect.runPromise(
      Effect.succeed("ok").pipe(
        traceDurableObjectCall("WorkspaceObject", "join"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    const callSpan = rec.spans().find((s) => s.name === "WorkspaceObject/join" && s.kind === SpanKind.CLIENT);
    assert.ok(callSpan !== undefined);
    assert.equal(callSpan.attributes[ATTR_DURABLE_OBJECT_CLASS], "WorkspaceObject");

    // 3. Dual Effect/Stream Durable Object stub proxy (like Alchemy asEffectOrStream).
    const makeDual = <A>(effect: Effect.Effect<A>, items: readonly A[]) => {
      const stream = Stream.fromArray(items);
      return Object.assign(effect, {
        [Stream.TypeId]: stream[Stream.TypeId],
        channel: stream.channel,
      });
    };
    const rawStub = {
      id: "stub-1",
      fetchOne: (x: number) => makeDual(Effect.succeed(x * 2), [x * 2]),
      subscribe: () => makeDual(Effect.succeed("first"), ["a", "b"]),
    };
    const stub = traceDurableObjectStub("ChannelObject", rawStub);
    assert.equal(stub.id, "stub-1");

    const effVal = stub.fetchOne(21);
    assert.equal(Effect.isEffect(effVal), true);
    assert.equal(Stream.isStream(effVal), true);
    assert.equal(await Effect.runPromise(effVal.pipe(Effect.provide(layer(rec.telemetry)))), 42);

    const streamVal = stub.subscribe();
    assert.equal(Effect.isEffect(streamVal), true);
    assert.equal(Stream.isStream(streamVal), true);
    const collected = await Effect.runPromise(
      Stream.runCollect(streamVal).pipe(Effect.provide(layer(rec.telemetry))),
    );
    assert.deepEqual([...collected], ["a", "b"]);

    const fetchSpan = rec
      .spans()
      .find((s) => s.name === "ChannelObject/fetchOne" && s.kind === SpanKind.CLIENT);
    const subSpan = rec
      .spans()
      .find((s) => s.name === "ChannelObject/subscribe" && s.kind === SpanKind.CLIENT);
    assert.ok(fetchSpan && subSpan);
    assert.equal(fetchSpan.attributes[ATTR_DURABLE_OBJECT_CLASS], "ChannelObject");
    assert.equal(subSpan.attributes[ATTR_DURABLE_OBJECT_CLASS], "ChannelObject");

    // 4. enrichDurableObjectRpc annotates active span without creating a duplicate span.
    const handlers = enrichDurableObjectRpc("ChannelObject", {
      SendMessage: () => Effect.succeed("ok"),
      Watch: () => Stream.fromArray([1, 2]),
    });
    const beforeCount = rec.spans().length;
    await Effect.runPromise(
      handlers
        .SendMessage()
        .pipe(
          Effect.withSpan("RpcServer.SendMessage", { kind: "server" }),
          Effect.provide(layer(rec.telemetry)),
        ),
    );
    const afterEffectSpans = rec.spans().slice(beforeCount);
    assert.equal(afterEffectSpans.length, 1, "enrichDurableObjectRpc must not open a duplicate span");
    assert.equal(afterEffectSpans[0]?.name, "RpcServer.SendMessage");
    assert.equal(afterEffectSpans[0]?.attributes[ATTR_DURABLE_OBJECT_CLASS], "ChannelObject");

    const beforeStreamCount = rec.spans().length;
    const streamOut = await Effect.runPromise(
      Stream.runCollect(handlers.Watch()).pipe(
        Effect.withSpan("RpcServer.Watch", { kind: "server" }),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    assert.deepEqual([...streamOut], [1, 2]);
    const afterStreamSpans = rec.spans().slice(beforeStreamCount);
    assert.equal(afterStreamSpans.length, 1);
    assert.equal(afterStreamSpans[0]?.attributes[ATTR_DURABLE_OBJECT_CLASS], "ChannelObject");
  }));

test("withAlarmSpan, linkCarriers, and withCronSpan emit SpanKind.SERVER timer roots with semconv attributes", () =>
  withRecorder(async (rec) => {
    const carrier1 = await Effect.runPromise(
      captureContext.pipe(Effect.withSpan("op.1"), Effect.provide(layer(rec.telemetry))),
    );
    const carrier2 = await Effect.runPromise(
      captureContext.pipe(Effect.withSpan("op.2"), Effect.provide(layer(rec.telemetry))),
    );

    // Alarm with upfront links + dynamic linkCarriers inside the alarm body.
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* linkCarriers([carrier2, carrier2, undefined]);
      }).pipe(
        withAlarmSpan("ChannelObject", "drainOutbox", [carrier1]),
        Effect.withSpan("unrelated.outer"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );

    const alarmSpan = rec.spans().find((s) => s.name === "ChannelObject alarm drainOutbox");
    assert.ok(alarmSpan !== undefined);
    assert.equal(alarmSpan.kind, SpanKind.SERVER);
    assert.equal(alarmSpan.parentSpanContext, undefined);
    assert.equal(alarmSpan.attributes[ATTR_DURABLE_OBJECT_CLASS], "ChannelObject");
    assert.equal(alarmSpan.attributes["faas.trigger"], "timer");
    assert.equal(alarmSpan.links.length, 2);

    // Cron with job name and scheduledTime.
    const scheduledMs = Date.UTC(2026, 11, 6, 12, 0, 0);
    await Effect.runPromise(
      Effect.void.pipe(
        withCronSpan("*/5 * * * *", { job: "cleanup", scheduledTime: scheduledMs }),
        Effect.withSpan("unrelated.outer"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    const cronSpan = rec.spans().find((s) => s.name === "scheduled cleanup");
    assert.ok(cronSpan !== undefined);
    assert.equal(cronSpan.kind, SpanKind.SERVER);
    assert.equal(cronSpan.parentSpanContext, undefined);
    assert.equal(cronSpan.attributes["faas.trigger"], "timer");
    assert.equal(cronSpan.attributes["faas.cron"], "*/5 * * * *");
    assert.equal(cronSpan.attributes["faas.time"], "2026-12-06T12:00:00.000Z");

    // Cron with shorthand string job.
    await Effect.runPromise(
      Effect.void.pipe(withCronSpan("0 * * * *", "hourly"), Effect.provide(layer(rec.telemetry))),
    );
    assert.ok(rec.spans().some((s) => s.name === "scheduled hourly" && s.kind === SpanKind.SERVER));
  }));

test("withQueueBatchSpan emits SpanKind.CONSUMER, links deduplicated _o11y carriers, preserves origin invariant, and calls onBatchCount", () =>
  withRecorder(async (rec) => {
    const originA: Carrier = await Effect.runPromise(
      captureContext.pipe(Effect.withSpan("origin.a"), Effect.provide(layer(rec.telemetry))),
    );
    const originB: Carrier = await Effect.runPromise(
      captureContext.pipe(Effect.withSpan("origin.b"), Effect.provide(layer(rec.telemetry))),
    );
    assert.ok(serializeCarrier(originA).length > 0);

    const batchSizeMetric = Metric.histogram("app.queue.batch.size", { boundaries: [1, 5, 10] });
    const observedCounts: number[] = [];

    // Mix of Cloudflare Message shape ({ body: payload }), bare payload, duplicate carrier, and pre-deploy message without _o11y.
    const messages = [
      { id: "m1", body: attachQueueCarrier({ event: "e1" }, originA) },
      { id: "m2", body: attachQueueCarrier({ event: "e2" }, originA) }, // duplicate carrier
      { id: "m3", body: { event: "pre-deploy-no-carrier" } }, // no carrier -> must NOT fabricate link
      attachQueueCarrier({ event: "e4" }, originB), // bare payload
    ];

    const consumer = withQueueBatchSpan("projection", {
      onBatchCount: (count) => {
        observedCounts.push(count);
        return Metric.update(batchSizeMetric, count);
      },
    })((stream: Stream.Stream<unknown>) => Stream.runDrain(stream));

    await Effect.runPromise(
      consumer(Stream.fromArray(messages)).pipe(
        Effect.withSpan("unrelated.outer"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );

    assert.deepEqual(observedCounts, [4]);
    const queueSpan = rec.spans().find((s) => s.name === "process projection");
    assert.ok(queueSpan !== undefined);
    assert.equal(queueSpan.kind, SpanKind.CONSUMER);
    assert.equal(queueSpan.parentSpanContext, undefined);
    assert.equal(queueSpan.attributes["messaging.system"], "cloudflare_queues");
    assert.equal(queueSpan.attributes["messaging.operation.type"], "process");
    assert.equal(queueSpan.attributes["messaging.operation.name"], "process");
    assert.equal(queueSpan.attributes["messaging.destination.name"], "projection");
    assert.equal(queueSpan.attributes["faas.trigger"], "pubsub");
    assert.equal(queueSpan.attributes["messaging.batch.message_count"], 4);

    // Exactly 2 deduplicated links (originA + originB); pre-deploy message added no link.
    assert.equal(queueSpan.links.length, 2);
    const originASpan = rec.spans().find((s) => s.name === "origin.a");
    const originBSpan = rec.spans().find((s) => s.name === "origin.b");
    assert.ok(originASpan && originBSpan);
    assert.deepEqual(
      queueSpan.links.map((l) => l.context.spanId),
      [originASpan.spanContext().spanId, originBSpan.spanContext().spanId],
    );

    const collected = await rec.metrics();
    const hist = collected.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === "app.queue.batch.size");
    assert.ok(hist !== undefined);
    const dp = hist.dataPoints[0];
    assert.ok(dp !== undefined);
    const histVal = dp.value as { count: number; sum: number };
    assert.equal(histVal.count, 1);
    assert.equal(histVal.sum, 4);
  }));

test("nested withLinkedContext preserves inner carrier baggage and restores outer baggage upon exit", () =>
  withRecorder(async (rec) => {
    const outerCarrier: Carrier = {
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      baggage: "k=outer,a=1",
    };
    const innerCarrier: Carrier = {
      traceparent: "00-5bf92f3577b34da6a3ce929d0e0e4736-11f067aa0ba902b7-01",
      baggage: "k=inner,b=2",
    };

    const readBag = () => {
      const bag = otelPropagation.getBaggage(otelContext.active());
      return {
        k: bag?.getEntry("k")?.value,
        a: bag?.getEntry("a")?.value,
        b: bag?.getEntry("b")?.value,
      };
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const beforeInner = readBag();
        const insideInner = yield* Effect.gen(function* () {
          yield* Effect.sleep("5 millis");
          return readBag();
        }).pipe(withLinkedContext(innerCarrier, "inner.linked"));
        yield* Effect.sleep("5 millis");
        const afterInner = readBag();
        return { beforeInner, insideInner, afterInner };
      }).pipe(withLinkedContext(outerCarrier, "outer.linked"), Effect.provide(layer(rec.telemetry))),
    );

    assert.deepEqual(result.beforeInner, { k: "outer", a: "1", b: undefined });
    assert.deepEqual(result.insideInner, { k: "inner", a: "1", b: "2" });
    assert.deepEqual(result.afterInner, { k: "outer", a: "1", b: undefined });
  }));

test("captureContext preserves OtelTraceFlags and OtelTraceState annotations on ExternalSpan", () =>
  withRecorder(async (rec) => {
    const external = OtelTracer.makeExternalSpan({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: 1,
      traceState: "vendor=abc",
    });
    const captured = await Effect.runPromise(
      captureContext.pipe(Effect.withParentSpan(external), Effect.provide(layer(rec.telemetry))),
    );
    assert.equal(captured.traceparent, "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
    assert.equal(captured.tracestate, "vendor=abc");
  }));
