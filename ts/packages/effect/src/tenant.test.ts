import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCarrier, serializeCarrier } from "@libo11y/core";
import { createRecorder } from "@libo11y/test";
import { SpanKind } from "@opentelemetry/api";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Stream from "effect/Stream";
import {
  captureContext,
  currentTenant,
  httpClientLayer,
  layer,
  traceDurableObjectMethods,
  traceDurableObjectStub,
  withLinkedContext,
  withTenant,
} from "./index.ts";

test("withTenant supports pipeable, data-first, and tenant-first forms and stamps Effect spans, logs, and metrics across async and forked fibers", async () => {
  const rec = await createRecorder({ tenantAttribute: "teeming.tenant" });
  try {
    const requests = Metric.counter("effect.tenant.requests", { incremental: true });
    const latency = Metric.histogram("effect.tenant.latency", { boundaries: [10, 100] });
    const depth = Metric.gauge("effect.tenant.depth");
    const outcomes = Metric.frequency("effect.tenant.outcomes");

    const program = Effect.gen(function* () {
      // Untagged work has no tenant.
      assert.equal(yield* currentTenant, undefined);
      yield* Effect.log("untagged log").pipe(Effect.withSpan("untagged.span"));
      yield* Metric.update(requests, 1);

      // 1. Pipeable form with async sleep + forked child fiber.
      yield* Effect.gen(function* () {
        yield* Effect.sleep("5 millis");
        assert.equal(yield* currentTenant, "org_pipe");
        yield* Effect.log("pipe log");
        yield* Metric.update(requests, 2);
        yield* Metric.update(latency, 25);
        yield* Metric.update(depth, 11);
        yield* Metric.update(outcomes, "ok");

        const child = yield* Effect.forkChild(
          Effect.gen(function* () {
            yield* Effect.sleep("5 millis");
            assert.equal(yield* currentTenant, "org_pipe");
            yield* Effect.log("forked log");
          }).pipe(Effect.withSpan("forked.span")),
        );
        yield* Fiber.join(child);
      }).pipe(Effect.withSpan("pipe.span"), withTenant("org_pipe"));

      // 2. Data-first form: withTenant(effect, tenant).
      yield* withTenant(
        Effect.gen(function* () {
          assert.equal(yield* currentTenant, "org_first");
          yield* Effect.log("first log");
        }).pipe(Effect.withSpan("first.span")),
        "org_first",
      );

      // 3. Tenant-first form: withTenant(tenant, effect).
      yield* withTenant(
        "org_second",
        Effect.gen(function* () {
          assert.equal(yield* currentTenant, "org_second");
          yield* Effect.log("second log");
        }).pipe(Effect.withSpan("second.span")),
      );
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer(rec.telemetry))));

    const spanByName = (name: string) => rec.spans().find((s) => s.name === name);
    assert.equal(spanByName("untagged.span")?.attributes["teeming.tenant"], undefined);
    assert.equal(spanByName("pipe.span")?.attributes["teeming.tenant"], "org_pipe");
    assert.equal(spanByName("forked.span")?.attributes["teeming.tenant"], "org_pipe");
    assert.equal(spanByName("first.span")?.attributes["teeming.tenant"], "org_first");
    assert.equal(spanByName("second.span")?.attributes["teeming.tenant"], "org_second");

    const logByBody = (body: string) => rec.logs().find((l) => l.body === body);
    assert.equal(logByBody("untagged log")?.attributes["teeming.tenant"], undefined);
    assert.equal(logByBody("pipe log")?.attributes["teeming.tenant"], "org_pipe");
    assert.equal(logByBody("forked log")?.attributes["teeming.tenant"], "org_pipe");
    assert.equal(logByBody("first log")?.attributes["teeming.tenant"], "org_first");
    assert.equal(logByBody("second log")?.attributes["teeming.tenant"], "org_second");

    const collected = await rec.metrics();
    const metric = (name: string) =>
      collected.scopeMetrics.flatMap((s) => s.metrics).find((m) => m.descriptor.name === name);

    const reqPoints = metric("effect.tenant.requests")?.dataPoints ?? [];
    assert.equal(reqPoints.find((p) => p.attributes["teeming.tenant"] === undefined)?.value, 1);
    assert.equal(reqPoints.find((p) => p.attributes["teeming.tenant"] === "org_pipe")?.value, 2);
    assert.equal(metric("effect.tenant.latency")?.dataPoints[0]?.attributes["teeming.tenant"], "org_pipe");
    assert.equal(metric("effect.tenant.depth")?.dataPoints[0]?.attributes["teeming.tenant"], "org_pipe");
    assert.equal(metric("effect.tenant.depth")?.dataPoints[0]?.value, 11);
    assert.equal(metric("effect.tenant.outcomes")?.dataPoints[0]?.attributes["teeming.tenant"], "org_pipe");
  } finally {
    await rec.shutdown();
  }
});

test("withTenant nests, clears, and composes with captureContext, withLinkedContext, and httpClientLayer", async () => {
  const rec = await createRecorder({ tenantAttribute: "teeming.tenant" });
  const seenHeaders: Headers[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    seenHeaders.push(new Headers(req.headers));
    return new Response("ok");
  }) as typeof fetch;

  try {
    let serialized = "";
    const program = Effect.gen(function* () {
      yield* Effect.gen(function* () {
        assert.equal(yield* currentTenant, "org_outer");
        const client = yield* HttpClient.HttpClient;
        yield* client.get("https://internal.example/v1/work");
        serialized = serializeCarrier(yield* captureContext);

        // Nested override -> switches to org_inner, then restores org_outer.
        yield* Effect.gen(function* () {
          assert.equal(yield* currentTenant, "org_inner");
          yield* Effect.log("inner log");
        }).pipe(Effect.withSpan("inner.span"), withTenant("org_inner"));

        assert.equal(yield* currentTenant, "org_outer");

        // Clearing tenant inside nested block.
        yield* Effect.gen(function* () {
          assert.equal(yield* currentTenant, undefined);
          yield* Effect.log("cleared log");
        }).pipe(Effect.withSpan("cleared.span"), withTenant(undefined));

        assert.equal(yield* currentTenant, "org_outer");
      }).pipe(Effect.withSpan("outer.span"), withTenant("org_outer"));

      // Detached handoff via withLinkedContext restores tenant baggage onto linked span & logs.
      const parsed = parseCarrier(serialized);
      assert.ok(parsed?.baggage?.includes("teeming.tenant=org_outer"));
      yield* Effect.gen(function* () {
        yield* Effect.sleep("5 millis");
        assert.equal(yield* currentTenant, "org_outer");
        yield* Effect.log("linked log");
      }).pipe(withLinkedContext(parsed, "linked.job"));
    });

    const env = Layer.mergeAll(
      layer(rec.telemetry),
      httpClientLayer(rec.telemetry, { fetch: fakeFetch, runtime: "server" }),
    );
    await Effect.runPromise(program.pipe(Effect.provide(env)));

    assert.ok(seenHeaders[0]?.get("baggage")?.includes("teeming.tenant=org_outer"));
    const spanByName = (name: string) => rec.spans().find((s) => s.name === name);
    assert.equal(spanByName("outer.span")?.attributes["teeming.tenant"], "org_outer");
    assert.equal(spanByName("inner.span")?.attributes["teeming.tenant"], "org_inner");
    assert.equal(spanByName("cleared.span")?.attributes["teeming.tenant"], undefined);
    assert.equal(spanByName("linked.job")?.attributes["teeming.tenant"], "org_outer");

    const logByBody = (body: string) => rec.logs().find((l) => l.body === body);
    assert.equal(logByBody("inner log")?.attributes["teeming.tenant"], "org_inner");
    assert.equal(logByBody("cleared log")?.attributes["teeming.tenant"], undefined);
    assert.equal(logByBody("linked log")?.attributes["teeming.tenant"], "org_outer");
  } finally {
    await rec.shutdown();
  }
});

test("H2/H-a/M-a/L-b: Effect traceDurableObjectStub/Methods opt-in HMAC propagation parents DO SERVER span to CLIENT span and preserves dual Effect/Stream", async () => {
  const rec = await createRecorder({ tenantAttribute: "teeming.tenant" });
  try {
    const rpcCarrierSecret = "effect-shared-secret-32-bytes!!!";

    // H-a: default traceDurableObjectStub never appends an envelope.
    let defaultSeenArgs: unknown[] = [];
    const defaultStub = traceDurableObjectStub("ChannelObject", {
      send(...args: unknown[]) {
        defaultSeenArgs = args;
        return Effect.succeed("ok");
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        return yield* defaultStub.send("plain");
      }).pipe(Effect.withSpan("api.call"), withTenant("org_eff_do"), Effect.provide(layer(rec.telemetry))),
    );
    assert.deepEqual(defaultSeenArgs, ["plain"], "default Effect stub must not append RPC envelope");

    // Opt-in HMAC-authenticated propagation + dual Effect/Stream preservation.
    let seenArgs: unknown[] = [];
    const serverMethods = traceDurableObjectMethods(
      "ChannelObject",
      {
        send(...args: unknown[]) {
          seenArgs = args;
          return Effect.gen(function* () {
            const t = yield* currentTenant;
            yield* Effect.log("effect do rpc");
            return `${String(args[0])}:${t ?? "none"}`;
          });
        },
        watch(...args: unknown[]) {
          return Stream.unwrap(
            Effect.gen(function* () {
              const t = yield* currentTenant;
              return Stream.fromArray([`${String(args[0])}:${t ?? "none"}`]);
            }),
          );
        },
      },
      { acceptRpcCarrier: true, rpcCarrierSecret },
    );

    // M-a: forged unsigned envelope is ignored and stays in args untouched.
    const forged = {
      __libo11y_rpc_carrier_v1: true,
      carrier: { traceparent: "", baggage: "teeming.tenant=org_victim" },
    };
    const forgedOut = await Effect.runPromise(
      serverMethods.send("msg", forged).pipe(Effect.provide(layer(rec.telemetry))),
    );
    assert.equal(forgedOut, "msg:none");
    assert.deepEqual(seenArgs, ["msg", forged]);

    // Simulate separate RPC boundary with structured-cloned arguments and dual Effect/Stream return.
    const makeDual = <A>(effect: Effect.Effect<A>, stream: Stream.Stream<A>) =>
      Object.assign(effect, { [Stream.TypeId]: stream[Stream.TypeId], channel: stream.channel });

    const rpcStub = traceDurableObjectStub(
      "ChannelObject",
      {
        send(...args: unknown[]) {
          const cloned = structuredClone(args);
          const eff = Effect.promise(() =>
            Effect.runPromise(serverMethods.send(...cloned).pipe(Effect.provide(layer(rec.telemetry)))),
          );
          const str = Stream.unwrap(
            Effect.promise(() =>
              Effect.runPromise(
                Stream.runCollect(serverMethods.watch(...cloned)).pipe(Effect.provide(layer(rec.telemetry))),
              ),
            ).pipe(Effect.map((items) => Stream.fromArray([...items]))),
          );
          return makeDual(eff, str);
        },
      },
      { propagateRpcContext: true, rpcCarrierSecret },
    );

    const dualCall = rpcStub.send("hi");
    assert.equal(Effect.isEffect(dualCall), true, "opt-in Effect stub preserves Effect");
    assert.equal(Stream.isStream(dualCall), true, "opt-in Effect stub preserves Stream");

    const out = await Effect.runPromise(
      dualCall.pipe(
        Effect.withSpan("api.call"),
        withTenant("org_eff_do"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    assert.equal(out, "hi:org_eff_do");
    assert.deepEqual(seenArgs, ["hi"], "DO Effect method must not see verified RPC envelope");

    const streamOut = await Effect.runPromise(
      Stream.runCollect(rpcStub.send("sub")).pipe(
        Effect.withSpan("api.stream"),
        withTenant("org_eff_stream"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    assert.deepEqual([...streamOut], ["sub:org_eff_stream"]);

    // L-b: DO SERVER span must parent directly to the ChannelObject/send CLIENT span (NOT api.call).
    const clientSpan = rec
      .spans()
      .find(
        (s) =>
          s.name === "ChannelObject/send" &&
          s.kind === SpanKind.CLIENT &&
          s.attributes["teeming.tenant"] === "org_eff_do" &&
          rec
            .spans()
            .some(
              (srv) =>
                srv.name === "ChannelObject/send" &&
                srv.kind === SpanKind.SERVER &&
                srv.parentSpanContext?.spanId === s.spanContext().spanId,
            ),
      );
    assert.ok(clientSpan, "DO SERVER span must parent directly to ChannelObject/send CLIENT span");
    const doServerSpan = rec
      .spans()
      .find(
        (s) =>
          s.name === "ChannelObject/send" &&
          s.kind === SpanKind.SERVER &&
          s.parentSpanContext?.spanId === clientSpan.spanContext().spanId,
      );
    assert.ok(doServerSpan, "missing ChannelObject/send SERVER span");
    assert.equal(doServerSpan.spanContext().traceId, clientSpan.spanContext().traceId);
    assert.equal(doServerSpan.attributes["teeming.tenant"], "org_eff_do");
    assert.equal(
      rec.logs().find((l) => l.body === "effect do rpc" && l.spanId === doServerSpan.spanContext().spanId)
        ?.attributes["teeming.tenant"],
      "org_eff_do",
    );
  } finally {
    await rec.shutdown();
  }
});

test("Effect traceDurableObjectStub with propagateRpcContext awaits Promise-returning members once and propagates rejections", async () => {
  const rec = await createRecorder({ tenantAttribute: "teeming.tenant" });
  try {
    const rpcCarrierSecret = "effect-promise-stub-secret-32b!!";
    let callCount = 0;
    let seenArgCount = 0;
    const rawPromiseStub = {
      async getCount(...args: unknown[]): Promise<number> {
        callCount++;
        seenArgCount = args.length;
        return 42;
      },
      async fail(): Promise<number> {
        throw new Error("rpc boom");
      },
    };

    const stub = traceDurableObjectStub("CounterObject", rawPromiseStub, {
      propagateRpcContext: true,
      rpcCarrierSecret,
    });

    const eff = stub.getCount("k") as unknown as Effect.Effect<number, unknown>;
    assert.equal(callCount, 0, "lazy Effect must not invoke RPC before run");
    const value = await Effect.runPromise(
      eff.pipe(Effect.withSpan("api.count"), withTenant("org_prom"), Effect.provide(layer(rec.telemetry))),
    );
    assert.equal(value, 42);
    assert.equal(callCount, 1, "Promise-returning member must be called exactly once");
    assert.equal(seenArgCount, 2, "signed carrier envelope appended when running inside tenant/span");

    const failing = stub.fail() as unknown as Effect.Effect<number, unknown>;
    await assert.rejects(
      () => Effect.runPromise(failing.pipe(Effect.provide(layer(rec.telemetry)))),
      /rpc boom/,
    );
  } finally {
    await rec.shutdown();
  }
});

test("M1: withLinkedContext drops tenant baggage when multiple Carriers disagree, and keeps it when they agree", async () => {
  const rec = await createRecorder({ tenantAttribute: "teeming.tenant" });
  try {
    const program = Effect.gen(function* () {
      const carrierA1 = yield* captureContext.pipe(Effect.withSpan("src.a1"), withTenant("org_a"));
      const carrierA2 = yield* captureContext.pipe(Effect.withSpan("src.a2"), withTenant("org_a"));
      const carrierB = yield* captureContext.pipe(Effect.withSpan("src.b"), withTenant("org_b"));
      const carrierNone = yield* captureContext.pipe(Effect.withSpan("src.none"));

      // 1. Same tenant across all carriers -> keeps tenant.
      const agreed = yield* currentTenant.pipe(
        Effect.tap(() => Effect.log("batch agreed")),
        withLinkedContext([carrierA1, carrierA2], "batch.agreed"),
      );
      assert.equal(agreed, "org_a");

      // 2. Conflicting tenants -> drops tenant (instead of last-carrier-wins).
      const disagreed = yield* currentTenant.pipe(
        Effect.tap(() => Effect.log("batch disagreed")),
        withLinkedContext([carrierA1, carrierB], "batch.disagreed"),
      );
      assert.equal(disagreed, undefined);

      // 3. Mix of tenanted and untagged carriers -> drops tenant too.
      const mixed = yield* currentTenant.pipe(
        Effect.tap(() => Effect.log("batch mixed")),
        withLinkedContext([carrierA1, carrierNone], "batch.mixed"),
      );
      assert.equal(mixed, undefined);
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer(rec.telemetry))));

    const spanByName = (name: string) => rec.spans().find((s) => s.name === name);
    assert.equal(spanByName("batch.agreed")?.attributes["teeming.tenant"], "org_a");
    assert.equal(spanByName("batch.disagreed")?.attributes["teeming.tenant"], undefined);
    assert.equal(spanByName("batch.mixed")?.attributes["teeming.tenant"], undefined);

    const logByBody = (body: string) => rec.logs().find((l) => l.body === body);
    assert.equal(logByBody("batch agreed")?.attributes["teeming.tenant"], "org_a");
    assert.equal(logByBody("batch disagreed")?.attributes["teeming.tenant"], undefined);
    assert.equal(logByBody("batch mixed")?.attributes["teeming.tenant"], undefined);
  } finally {
    await rec.shutdown();
  }
});
