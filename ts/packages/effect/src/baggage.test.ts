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
  getBaggageValue,
  httpClientLayer,
  layer,
  traceDurableObjectMethods,
  traceDurableObjectStub,
  withBaggage,
  withLinkedContext,
  withTenant,
} from "./index.ts";

const TENANT = "app.tenant";

test("withBaggage and withTenant support pipeable and data-first forms and stamp allowlisted keys on Effect spans, logs, and metrics across async and forked fibers", async () => {
  const rec = await createRecorder({ baggageAttributes: [TENANT] });
  try {
    const requests = Metric.counter("effect.tenant.requests", { incremental: true });
    const latency = Metric.histogram("effect.tenant.latency", { boundaries: [10, 100] });
    const depth = Metric.gauge("effect.tenant.depth");
    const outcomes = Metric.frequency("effect.tenant.outcomes");

    const program = Effect.gen(function* () {
      // Untagged work has no tenant.
      assert.equal(yield* currentTenant(TENANT), undefined);
      yield* Effect.log("untagged log").pipe(Effect.withSpan("untagged.span"));
      yield* Metric.update(requests, 1);

      // 1. Pipeable form with async sleep + forked child fiber.
      yield* Effect.gen(function* () {
        yield* Effect.sleep("5 millis");
        assert.equal(yield* currentTenant(TENANT), "org_pipe");
        yield* Effect.log("pipe log");
        yield* Metric.update(requests, 2);
        yield* Metric.update(latency, 25);
        yield* Metric.update(depth, 11);
        yield* Metric.update(outcomes, "ok");

        const child = yield* Effect.forkChild(
          Effect.gen(function* () {
            yield* Effect.sleep("5 millis");
            assert.equal(yield* currentTenant(TENANT), "org_pipe");
            yield* Effect.log("forked log");
          }).pipe(Effect.withSpan("forked.span")),
        );
        yield* Fiber.join(child);
      }).pipe(
        Effect.withSpan("pipe.span"),
        withBaggage({ [TENANT]: "org_pipe", "app.secret": "not_listed" }),
      );

      // 2. Data-first form: withTenant(effect, key, tenant).
      yield* withTenant(
        Effect.gen(function* () {
          assert.equal(yield* currentTenant(TENANT), "org_first");
          yield* Effect.log("first log");
        }).pipe(Effect.withSpan("first.span")),
        TENANT,
        "org_first",
      );

      // 3. Data-first withBaggage, read back with getBaggageValue.
      yield* withBaggage(
        Effect.gen(function* () {
          assert.equal(yield* getBaggageValue(TENANT), "org_second");
          assert.equal(yield* getBaggageValue("app.plan"), "pro");
          yield* Effect.log("second log");
        }).pipe(Effect.withSpan("second.span")),
        { [TENANT]: "org_second", "app.plan": "pro" },
      );
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer(rec.telemetry))));

    const spanByName = (name: string) => rec.spans().find((s) => s.name === name);
    assert.equal(spanByName("untagged.span")?.attributes["app.tenant"], undefined);
    assert.equal(spanByName("pipe.span")?.attributes["app.tenant"], "org_pipe");
    assert.equal(spanByName("forked.span")?.attributes["app.tenant"], "org_pipe");
    assert.equal(spanByName("first.span")?.attributes["app.tenant"], "org_first");
    assert.equal(spanByName("second.span")?.attributes["app.tenant"], "org_second");
    // Keys not listed in baggageAttributes are never copied.
    for (const span of rec.spans()) {
      assert.equal(span.attributes["app.secret"], undefined);
      assert.equal(span.attributes["app.plan"], undefined);
    }
    for (const log of rec.logs()) assert.equal(log.attributes["app.secret"], undefined);

    const logByBody = (body: string) => rec.logs().find((l) => l.body === body);
    assert.equal(logByBody("untagged log")?.attributes["app.tenant"], undefined);
    assert.equal(logByBody("pipe log")?.attributes["app.tenant"], "org_pipe");
    assert.equal(logByBody("forked log")?.attributes["app.tenant"], "org_pipe");
    assert.equal(logByBody("first log")?.attributes["app.tenant"], "org_first");
    assert.equal(logByBody("second log")?.attributes["app.tenant"], "org_second");

    const collected = await rec.metrics();
    const metric = (name: string) =>
      collected.scopeMetrics.flatMap((s) => s.metrics).find((m) => m.descriptor.name === name);

    const reqPoints = metric("effect.tenant.requests")?.dataPoints ?? [];
    assert.equal(reqPoints.find((p) => p.attributes["app.tenant"] === undefined)?.value, 1);
    assert.equal(reqPoints.find((p) => p.attributes["app.tenant"] === "org_pipe")?.value, 2);
    assert.equal(metric("effect.tenant.latency")?.dataPoints[0]?.attributes["app.tenant"], "org_pipe");
    assert.equal(metric("effect.tenant.depth")?.dataPoints[0]?.attributes["app.tenant"], "org_pipe");
    assert.equal(metric("effect.tenant.depth")?.dataPoints[0]?.value, 11);
    assert.equal(metric("effect.tenant.outcomes")?.dataPoints[0]?.attributes["app.tenant"], "org_pipe");
    for (const m of collected.scopeMetrics.flatMap((sm) => sm.metrics)) {
      for (const p of m.dataPoints) assert.equal(p.attributes["app.secret"], undefined);
    }
  } finally {
    await rec.shutdown();
  }
});

test("withTenant nests, clears, and composes with captureContext, withLinkedContext, and httpClientLayer", async () => {
  const rec = await createRecorder({ baggageAttributes: [TENANT] });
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
        assert.equal(yield* currentTenant(TENANT), "org_outer");
        const client = yield* HttpClient.HttpClient;
        yield* client.get("https://internal.example/v1/work");
        serialized = serializeCarrier(yield* captureContext);

        // Nested override -> switches to org_inner, then restores org_outer.
        yield* Effect.gen(function* () {
          assert.equal(yield* currentTenant(TENANT), "org_inner");
          yield* Effect.log("inner log");
        }).pipe(Effect.withSpan("inner.span"), withTenant(TENANT, "org_inner"));

        assert.equal(yield* currentTenant(TENANT), "org_outer");

        // Clearing tenant inside nested block.
        yield* Effect.gen(function* () {
          assert.equal(yield* currentTenant(TENANT), undefined);
          yield* Effect.log("cleared log");
        }).pipe(Effect.withSpan("cleared.span"), withTenant(TENANT, undefined));

        assert.equal(yield* currentTenant(TENANT), "org_outer");
      }).pipe(Effect.withSpan("outer.span"), withTenant(TENANT, "org_outer"));

      // Detached handoff via withLinkedContext restores tenant baggage onto linked span & logs.
      const parsed = parseCarrier(serialized);
      assert.ok(parsed?.baggage?.includes("app.tenant=org_outer"));
      yield* Effect.gen(function* () {
        yield* Effect.sleep("5 millis");
        assert.equal(yield* currentTenant(TENANT), "org_outer");
        yield* Effect.log("linked log");
      }).pipe(withLinkedContext(parsed, "linked.job"));
    });

    const env = Layer.mergeAll(
      layer(rec.telemetry),
      httpClientLayer(rec.telemetry, { fetch: fakeFetch, runtime: "server" }),
    );
    await Effect.runPromise(program.pipe(Effect.provide(env)));

    assert.ok(seenHeaders[0]?.get("baggage")?.includes("app.tenant=org_outer"));
    const spanByName = (name: string) => rec.spans().find((s) => s.name === name);
    assert.equal(spanByName("outer.span")?.attributes["app.tenant"], "org_outer");
    assert.equal(spanByName("inner.span")?.attributes["app.tenant"], "org_inner");
    assert.equal(spanByName("cleared.span")?.attributes["app.tenant"], undefined);
    assert.equal(spanByName("linked.job")?.attributes["app.tenant"], "org_outer");

    const logByBody = (body: string) => rec.logs().find((l) => l.body === body);
    assert.equal(logByBody("inner log")?.attributes["app.tenant"], "org_inner");
    assert.equal(logByBody("cleared log")?.attributes["app.tenant"], undefined);
    assert.equal(logByBody("linked log")?.attributes["app.tenant"], "org_outer");
  } finally {
    await rec.shutdown();
  }
});

test("Effect traceDurableObjectStub/Methods opt-in W3C context propagation parents the DO SERVER span to the CLIENT span and preserves dual Effect/Stream", async () => {
  const rec = await createRecorder({ baggageAttributes: [TENANT] });
  try {
    // By default traceDurableObjectStub never appends an argument.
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
      }).pipe(
        Effect.withSpan("api.call"),
        withTenant(TENANT, "org_eff_do"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    assert.deepEqual(defaultSeenArgs, ["plain"], "default Effect stub must not append a context argument");

    // Opt-in W3C context propagation + dual Effect/Stream preservation.
    let seenArgs: unknown[] = [];
    const serverMethods = traceDurableObjectMethods(
      "ChannelObject",
      {
        send(...args: unknown[]) {
          seenArgs = args;
          return Effect.gen(function* () {
            const t = yield* currentTenant(TENANT);
            yield* Effect.log("effect do rpc");
            return `${String(args[0])}:${t ?? "none"}`;
          });
        },
        watch(...args: unknown[]) {
          return Stream.unwrap(
            Effect.gen(function* () {
              const t = yield* currentTenant(TENANT);
              return Stream.fromArray([`${String(args[0])}:${t ?? "none"}`]);
            }),
          );
        },
      },
      { acceptRpcCarrier: true },
    );

    // An object that is not exactly a context argument is user data and stays in args.
    const lookalike = { __libo11y_rpc_context_v1: { baggage: 7 } };
    const lookalikeOut = await Effect.runPromise(
      serverMethods.send("msg", lookalike).pipe(Effect.provide(layer(rec.telemetry))),
    );
    assert.equal(lookalikeOut, "msg:none");
    assert.deepEqual(seenArgs, ["msg", lookalike]);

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
      { propagateRpcContext: true },
    );

    const dualCall = rpcStub.send("hi");
    assert.equal(Effect.isEffect(dualCall), true, "opt-in Effect stub preserves Effect");
    assert.equal(Stream.isStream(dualCall), true, "opt-in Effect stub preserves Stream");

    const out = await Effect.runPromise(
      dualCall.pipe(
        Effect.withSpan("api.call"),
        withTenant(TENANT, "org_eff_do"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    assert.equal(out, "hi:org_eff_do");
    assert.deepEqual(seenArgs, ["hi"], "DO Effect method must not see the context argument");

    const streamOut = await Effect.runPromise(
      Stream.runCollect(rpcStub.send("sub")).pipe(
        Effect.withSpan("api.stream"),
        withTenant(TENANT, "org_eff_stream"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    assert.deepEqual([...streamOut], ["sub:org_eff_stream"]);

    // The DO SERVER span must parent directly to the ChannelObject/send CLIENT span (NOT api.call).
    const clientSpan = rec
      .spans()
      .find(
        (s) =>
          s.name === "ChannelObject/send" &&
          s.kind === SpanKind.CLIENT &&
          s.attributes["app.tenant"] === "org_eff_do" &&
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
    assert.equal(doServerSpan.attributes["app.tenant"], "org_eff_do");
    assert.equal(
      rec.logs().find((l) => l.body === "effect do rpc" && l.spanId === doServerSpan.spanContext().spanId)
        ?.attributes["app.tenant"],
      "org_eff_do",
    );
  } finally {
    await rec.shutdown();
  }
});

test("Effect traceDurableObjectStub with propagateRpcContext awaits Promise-returning members once and propagates rejections", async () => {
  const rec = await createRecorder({ baggageAttributes: [TENANT] });
  try {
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
    });

    const eff = stub.getCount("k") as unknown as Effect.Effect<number, unknown>;
    assert.equal(callCount, 0, "lazy Effect must not invoke RPC before run");
    const value = await Effect.runPromise(
      eff.pipe(
        Effect.withSpan("api.count"),
        withTenant(TENANT, "org_prom"),
        Effect.provide(layer(rec.telemetry)),
      ),
    );
    assert.equal(value, 42);
    assert.equal(callCount, 1, "Promise-returning member must be called exactly once");
    assert.equal(seenArgCount, 2, "context argument appended when running inside a span with baggage");

    const failing = stub.fail() as unknown as Effect.Effect<number, unknown>;
    await assert.rejects(
      () => Effect.runPromise(failing.pipe(Effect.provide(layer(rec.telemetry)))),
      /rpc boom/,
    );
  } finally {
    await rec.shutdown();
  }
});

test("withLinkedContext drops an allowlisted baggage key when multiple Carriers disagree on it, and keeps it when they agree", async () => {
  const rec = await createRecorder({ baggageAttributes: [TENANT] });
  try {
    const program = Effect.gen(function* () {
      const carrierA1 = yield* captureContext.pipe(Effect.withSpan("src.a1"), withTenant(TENANT, "org_a"));
      const carrierA2 = yield* captureContext.pipe(Effect.withSpan("src.a2"), withTenant(TENANT, "org_a"));
      const carrierB = yield* captureContext.pipe(Effect.withSpan("src.b"), withTenant(TENANT, "org_b"));
      const carrierNone = yield* captureContext.pipe(Effect.withSpan("src.none"));

      // 1. Same tenant across all carriers -> keeps tenant.
      const agreed = yield* currentTenant(TENANT).pipe(
        Effect.tap(() => Effect.log("batch agreed")),
        withLinkedContext([carrierA1, carrierA2], "batch.agreed"),
      );
      assert.equal(agreed, "org_a");

      // 2. Conflicting tenants -> drops tenant (instead of last-carrier-wins).
      const disagreed = yield* currentTenant(TENANT).pipe(
        Effect.tap(() => Effect.log("batch disagreed")),
        withLinkedContext([carrierA1, carrierB], "batch.disagreed"),
      );
      assert.equal(disagreed, undefined);

      // 3. Mix of tenanted and untagged carriers -> drops tenant too.
      const mixed = yield* currentTenant(TENANT).pipe(
        Effect.tap(() => Effect.log("batch mixed")),
        withLinkedContext([carrierA1, carrierNone], "batch.mixed"),
      );
      assert.equal(mixed, undefined);
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer(rec.telemetry))));

    const spanByName = (name: string) => rec.spans().find((s) => s.name === name);
    assert.equal(spanByName("batch.agreed")?.attributes["app.tenant"], "org_a");
    assert.equal(spanByName("batch.disagreed")?.attributes["app.tenant"], undefined);
    assert.equal(spanByName("batch.mixed")?.attributes["app.tenant"], undefined);

    const logByBody = (body: string) => rec.logs().find((l) => l.body === body);
    assert.equal(logByBody("batch agreed")?.attributes["app.tenant"], "org_a");
    assert.equal(logByBody("batch disagreed")?.attributes["app.tenant"], undefined);
    assert.equal(logByBody("batch mixed")?.attributes["app.tenant"], undefined);
  } finally {
    await rec.shutdown();
  }
});
