/**
 * The baggage scopes (withBaggage, withTenant, withLinkedContext and the RPC callee side) work the
 * OpenTelemetry context out once per context they start from, not at every step Effect takes. These
 * tests count that work, and hold every signal to the tenant of the scope it was recorded in.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Carrier } from "@libo11y/core";
import { createRecorder, type Recorder } from "@libo11y/test";
import {
  type Context as OtelContext,
  context as otelContext,
  propagation as otelPropagation,
} from "@opentelemetry/api";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import {
  captureContext,
  currentTenant,
  getBaggageValue,
  httpClientLayer,
  layer,
  traceDurableObjectMethods,
  traceDurableObjectStub,
  withAlarmSpan,
  withBaggage,
  withCronSpan,
  withLinkedContext,
  withQueueBatchSpan,
  withTenant,
} from "./index.ts";
import { wrapSqlConnectTracer } from "./tracer.ts";

const TENANT = "app.tenant";
const PLAN = "app.plan";

type Scope = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const baggageOf = (entries: Record<string, string>) =>
  otelPropagation.createBaggage(
    Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, { value }])),
  );

const TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

const carrierOf = (baggage: string): Carrier => ({ traceparent: TRACEPARENT, baggage });

/** Counts the baggage writes to an OpenTelemetry context while run is running. */
async function countTransforms(run: () => Promise<unknown>): Promise<number> {
  const { setBaggage, deleteBaggage } = otelPropagation;
  let count = 0;
  otelPropagation.setBaggage = (ctx, baggage) => {
    count++;
    return setBaggage(ctx, baggage);
  };
  otelPropagation.deleteBaggage = (ctx) => {
    count++;
    return deleteBaggage(ctx);
  };
  try {
    await run();
  } finally {
    otelPropagation.setBaggage = setBaggage;
    otelPropagation.deleteBaggage = deleteBaggage;
  }
  return count;
}

/** Every signal, each recorded under a label, with the tenant it was recorded in. */
function signals(rec: Recorder) {
  const wire = new Map<string, string | null>();
  const carriers = new Map<string, string | undefined>();
  const recorded: { label: string; tenant: string | undefined }[] = [];
  const points = Metric.counter("effect.scope.points", { incremental: true });
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    wire.set(new URL(req.url).pathname.slice(1), req.headers.get("baggage"));
    return new Response("ok");
  }) as typeof fetch;

  const env = Layer.mergeAll(
    layer(rec.telemetry),
    httpClientLayer(rec.telemetry, { fetch: fakeFetch, runtime: "server" }),
  );

  const once = (label: string, tenant: string | undefined) =>
    Effect.gen(function* () {
      recorded.push({ label, tenant });
      assert.equal(yield* currentTenant(TENANT), tenant, `${label}: active tenant`);
      yield* Effect.log(`log ${label}`);
      yield* Metric.update(Metric.withAttributes(points, { label }), 1);
      yield* Effect.void.pipe(Effect.withSpan(`span ${label}`));
      const client = yield* HttpClient.HttpClient;
      yield* client.get(`https://internal.example/${label}`);
      const active = yield* Effect.currentSpan;
      const carrier = yield* captureContext;
      assert.ok(carrier.traceparent.includes(active.spanId), `${label}: carrier has the active span`);
      carriers.set(label, carrier.baggage);
    });

  /** Records every signal in the current scope: at once, after async boundaries, in a new span and in a fork. */
  const record = (label: string, tenant: string | undefined) =>
    Effect.gen(function* () {
      yield* once(`${label}.now`, tenant);
      yield* Effect.yieldNow;
      yield* once(`${label}.yielded`, tenant);
      yield* Effect.sleep("1 millis");
      yield* once(`${label}.slept`, tenant);
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
      yield* once(`${label}.promised`, tenant);
      yield* once(`${label}.spanned`, tenant).pipe(Effect.withSpan(`nested ${label}`));
      const child = yield* Effect.forkChild(
        Effect.sleep("1 millis").pipe(Effect.andThen(once(`${label}.forked`, tenant))),
      );
      yield* once(`${label}.beside`, tenant);
      yield* Fiber.join(child);
    });

  const check = async () => {
    const collected = await rec.metrics();
    const series = collected.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === "effect.scope.points");
    assert.ok(recorded.length > 0);
    for (const { label, tenant } of recorded) {
      const spans = rec.spans().filter((s) => s.name === `span ${label}`);
      assert.equal(spans.length, 1, `${label}: one span`);
      assert.equal(spans[0]?.attributes[TENANT], tenant, `${label}: span`);
      const logs = rec.logs().filter((l) => l.body === `log ${label}`);
      assert.equal(logs.length, 1, `${label}: one log`);
      assert.equal(logs[0]?.attributes[TENANT], tenant, `${label}: log`);
      const labelled = series?.dataPoints.filter((p) => p.attributes.label === label) ?? [];
      assert.equal(labelled.length, 1, `${label}: one metric point`);
      assert.equal(labelled[0]?.attributes[TENANT], tenant, `${label}: metric point`);
      for (const [name, baggage] of [
        ["request", wire.get(label)],
        ["carrier", carriers.get(label)],
      ] as const) {
        const sent = (baggage ?? "").split(",").filter((member) => member.startsWith(`${TENANT}=`));
        assert.deepEqual(sent, tenant === undefined ? [] : [`${TENANT}=${tenant}`], `${label}: ${name}`);
      }
    }
  };

  return { env, record, check };
}

async function withRecorder(run: (rec: Recorder) => Promise<void>): Promise<void> {
  const rec = await createRecorder({ baggageAttributes: [TENANT] });
  try {
    await run(rec);
  } finally {
    await rec.shutdown();
  }
}

const STEPS = 1000;

/** STEPS steps of each kind: plain ones, ones that give up the thread, and spans. */
const longEffect = Effect.gen(function* () {
  for (let i = 0; i < STEPS; i++) yield* Effect.suspend(() => Effect.void);
  for (let i = 0; i < STEPS; i++) yield* Effect.yieldNow;
  for (let i = 0; i < 5; i++) yield* Effect.sleep("1 millis");
});

test("a long effect in a tenant scope works its context out a few times, not at every step", () =>
  withRecorder(async (rec) => {
    const run = (effect: Effect.Effect<unknown>) =>
      countTransforms(() => Effect.runPromise(effect.pipe(Effect.provide(layer(rec.telemetry)))));

    const plain = await run(longEffect.pipe(withTenant(TENANT, "org_a")));
    assert.ok(plain <= 4, `in one scope: ${plain}`);

    const spanned = await run(longEffect.pipe(Effect.withSpan("long"), withTenant(TENANT, "org_a")));
    assert.ok(spanned <= 6, `in a span: ${spanned}`);

    // Two transforms per context here, one for each scope.
    const nested = await run(
      longEffect.pipe(withBaggage({ [PLAN]: "pro" }), Effect.withSpan("mid"), withTenant(TENANT, "org_a")),
    );
    assert.ok(nested <= 16, `in nested scopes: ${nested}`);

    const linked = await run(longEffect.pipe(withLinkedContext(carrierOf(`${TENANT}=org_a`), "linked")));
    assert.ok(linked <= 10, `in a linked context: ${linked}`);

    const traced = await run(
      longEffect.pipe(withTenant(TENANT, "org_b"), withTracer(forwarding), withTenant(TENANT, "org_a")),
    );
    assert.ok(traced <= 16, `with a tracer between two scopes: ${traced}`);
  }));

test("concurrent children of a tenant scope share its context instead of working it out at every step", () =>
  withRecorder(async (rec) => {
    const children = 20;
    const count = await countTransforms(() =>
      Effect.runPromise(
        Effect.all(
          Array.from({ length: children }, () => longEffect),
          { concurrency: "unbounded" },
        ).pipe(Effect.withSpan("parent"), withTenant(TENANT, "org_a"), Effect.provide(layer(rec.telemetry))),
      ),
    );
    assert.ok(count <= 2 * children, `${children} children: ${count}`);
  }));

/** Installs an application's own tracer, made from the current one, around an effect. */
const withTracer =
  (make: (base: Tracer.Tracer) => Tracer.Tracer): Scope =>
  (effect) =>
    Effect.withFiber((fiber) =>
      Effect.provideService(effect, Tracer.Tracer, make(fiber.getRef(Tracer.Tracer))),
    );

/** A tracer that hands everything on. */
const forwarding = (base: Tracer.Tracer): Tracer.Tracer =>
  Tracer.make({
    span: (options) => base.span(options),
    context: (primitive, fiber) =>
      base.context === undefined
        ? primitive["~effect/Effect/evaluate"](fiber)
        : base.context(primitive, fiber),
  });

/** A tracer that puts a step of its own around each step, and an entry of its own in the baggage. */
const wrapping = (base: Tracer.Tracer): Tracer.Tracer => {
  const own = () => {
    const active = otelContext.active();
    const baggage = otelPropagation.getBaggage(active) ?? otelPropagation.createBaggage();
    return otelPropagation.setBaggage(active, baggage.setEntry("app.wrapped", { value: "yes" }));
  };
  return Tracer.make({
    span: (options) => otelContext.with(own(), () => base.span(options)),
    context: (primitive, fiber) => {
      const step = {
        "~effect/Effect/evaluate": (current: typeof fiber) => primitive["~effect/Effect/evaluate"](current),
      } as typeof primitive;
      return otelContext.with(own(), () =>
        base.context === undefined ? step["~effect/Effect/evaluate"](fiber) : base.context(step, fiber),
      );
    },
  });
};

/** What may sit between two tenant scopes, and the tenant that is active inside it. */
const between: readonly (readonly [name: string, scope: Scope, tenant: string | undefined])[] = [
  ["nothing", (effect) => effect, "org_outer"],
  ["a span", (effect) => effect.pipe(Effect.withSpan("between")), "org_outer"],
  ["withBaggage", withBaggage({ [PLAN]: "pro" }), "org_outer"],
  ["withBaggage that sets the tenant", withBaggage({ [TENANT]: "org_between" }), "org_between"],
  ["withBaggage that removes the tenant", withBaggage({ [TENANT]: undefined }), undefined],
  ["withLinkedContext", withLinkedContext(carrierOf(`${TENANT}=org_linked`), "linked"), "org_linked"],
  [
    "withLinkedContext over carriers that disagree",
    withLinkedContext([carrierOf(`${TENANT}=org_x`), carrierOf(`${TENANT}=org_y`)], "linked"),
    undefined,
  ],
  [
    "RPC context",
    (effect) =>
      traceDurableObjectMethods(
        "Room",
        { call: (..._args: unknown[]) => effect },
        { acceptRpcCarrier: true },
      ).call({
        __libo11y_rpc_context_v1: {
          traceparent: TRACEPARENT,
          baggage: `${TENANT}=org_rpc`,
        },
      }),
    "org_rpc",
  ],
  [
    "a Durable Object call",
    (effect) => traceDurableObjectStub("Room", { call: () => effect }).call(),
    "org_outer",
  ],
  ["a Durable Object alarm", withAlarmSpan("Room", "tick"), "org_outer"],
  ["a cron job", withCronSpan("* * * * *", "sweep"), "org_outer"],
  [
    "a queue batch",
    (effect) => withQueueBatchSpan("jobs")(() => effect)(Stream.fromArray([{ body: {} }])),
    "org_outer",
  ],
  ["a tracer of the application", withTracer(forwarding), "org_outer"],
  ["a tracer that wraps each step", withTracer(wrapping), "org_outer"],
  ["the SQL connect tracer", withTracer(wrapSqlConnectTracer), "org_outer"],
  [
    "several tracers and scopes",
    (effect) =>
      effect.pipe(
        withTracer(forwarding),
        withTenant(TENANT, "org_middle"),
        withTracer(wrapping),
        withBaggage({ [PLAN]: "pro" }),
        withTracer(forwarding),
      ),
    "org_middle",
  ],
];

for (const [name, scope, tenant] of between) {
  test(`the inner tenant wins and the outer one is back afterwards, with ${name} between them`, () =>
    withRecorder(async (rec) => {
      const { env, record, check } = signals(rec);
      const program = Effect.gen(function* () {
        yield* record("before", undefined);
        yield* Effect.gen(function* () {
          yield* record("outer", "org_outer");
          yield* Effect.gen(function* () {
            yield* record("between", tenant);
            yield* record("inner", "org_inner").pipe(withTenant(TENANT, "org_inner"));
            yield* record("removed", undefined).pipe(withTenant(TENANT, undefined));
            yield* record("emptied", undefined).pipe(withTenant(TENANT, ""));
            yield* record("between.again", tenant);
          }).pipe(scope);
          yield* record("outer.again", "org_outer");
        }).pipe(withTenant(TENANT, "org_outer"));
        yield* record("after", undefined);
      });
      await Effect.runPromise(program.pipe(Effect.withSpan("root"), Effect.provide(env)));
      await check();
    }));
}

test("scopes on both sides of a tracer add up, and the scope of the effect that runs is what counts", () =>
  withRecorder(async (rec) => {
    const read = Effect.all([
      currentTenant(TENANT),
      getBaggageValue(PLAN),
      getBaggageValue("app.region"),
      getBaggageValue("app.wrapped"),
    ]);
    await Effect.runPromise(
      Effect.gen(function* () {
        const outer = yield* Effect.context<never>();
        yield* Effect.gen(function* () {
          assert.deepEqual(yield* read, ["org_inner", "pro", "eu", "yes"]);
          // Another run inside a step of the inner scope, with the outer scope's services.
          const again = yield* Effect.promise(() =>
            Effect.runPromiseWith(outer)(Effect.andThen(Effect.sleep("1 millis"), read)),
          );
          assert.equal(again[0], "org_outer");
          // A synchronous run, and spans made in it, inside a step and inside a span's start.
          assert.equal(Effect.runSyncWith(outer)(currentTenant(TENANT)), "org_outer");
        }).pipe(withBaggage({ [TENANT]: "org_inner", "app.region": "eu" }), withTracer(wrapping));
        assert.deepEqual(yield* read, ["org_outer", "pro", undefined, undefined]);
      }).pipe(withBaggage({ [TENANT]: "org_outer", [PLAN]: "pro" }), Effect.provide(layer(rec.telemetry))),
    );
  }));

test("fibers with different tenants, taking turns under one span, never see each other's", () =>
  withRecorder(async (rec) => {
    const { env, record, check } = signals(rec);
    const tenants = Array.from({ length: 12 }, (_, i) => `org_${i}`);
    const program = Effect.gen(function* () {
      const go = yield* Deferred.make<void>();
      const fibers = yield* Effect.forEach(tenants, (tenant) =>
        Effect.forkChild(
          Deferred.await(go).pipe(
            Effect.andThen(
              Effect.all(
                [
                  record(`${tenant}.a`, tenant),
                  record(`${tenant}.b`, `${tenant}_sub`).pipe(withTenant(TENANT, `${tenant}_sub`)),
                  record(`${tenant}.c`, tenant),
                ],
                { concurrency: "unbounded" },
              ),
            ),
            withTenant(TENANT, tenant),
          ),
        ),
      );
      yield* Deferred.succeed(go, undefined);
      yield* record("parent", "org_parent");
      yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber));
      yield* record("parent.again", "org_parent");
    });
    await Effect.runPromise(
      program.pipe(Effect.withSpan("root"), withTenant(TENANT, "org_parent"), Effect.provide(env)),
    );
    await check();
  }));

test("a scope adds its entries to whichever context its steps start from", () =>
  withRecorder(async (rec) => {
    const read = Effect.all([currentTenant(TENANT), getBaggageValue(PLAN)]);
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        // One scope, entered again from other contexts, as a runtime kept from it would be.
        const enter = (plan: string) =>
          otelContext.with(
            otelPropagation.setBaggage(
              otelContext.active(),
              baggageOf({ [PLAN]: plan, [TENANT]: "org_other" }),
            ),
            () => Effect.runPromiseWith(services)(Effect.andThen(Effect.sleep("1 millis"), read)),
          );
        const seen = yield* Effect.promise(() => Promise.all([enter("free"), enter("pro"), enter("free")]));
        assert.deepEqual(seen, [
          ["org_a", "free"],
          ["org_a", "pro"],
          ["org_a", "free"],
        ]);
        assert.deepEqual(yield* read, ["org_a", undefined]);
      }).pipe(withTenant(TENANT, "org_a"), Effect.provide(layer(rec.telemetry))),
    );
  }));

test("work that starts in a context the scope made stays in it", () =>
  withRecorder(async (rec) => {
    // Where Effect cannot restore a fiber's async context, each resumption starts in the last one the
    // scope made. A new context every time would grow without end in a loop.
    for (const tenant of ["org_a", undefined]) {
      await Effect.runPromise(
        Effect.gen(function* () {
          const services = yield* Effect.context<never>();
          const active = Effect.sync(() => otelContext.active());
          const made = yield* active;
          let current = made;
          for (let i = 0; i < 10; i++) {
            current = otelContext.with(current, () => Effect.runSyncWith(services)(active));
            assert.equal(current, made);
          }
        }).pipe(withTenant(TENANT, tenant), Effect.provide(layer(rec.telemetry))),
      );
    }
  }));

test("a scope keeps the entries it started with when the caller changes the object", () =>
  withRecorder(async (rec) => {
    const entries: Record<string, string | undefined> = { [TENANT]: "org_a" };
    const scoped = Effect.gen(function* () {
      const first = yield* currentTenant(TENANT);
      entries[TENANT] = "org_b";
      const same = yield* currentTenant(TENANT);
      const forked = yield* Fiber.join(yield* Effect.forkChild(currentTenant(TENANT)));
      // A child started in a span starts from a context the scope has not seen yet.
      const spanned = yield* Effect.forkChild(currentTenant(TENANT)).pipe(
        Effect.flatMap(Fiber.join),
        Effect.withSpan("later"),
      );
      return [first, same, forked, spanned];
    }).pipe(withBaggage(entries), Effect.provide(layer(rec.telemetry)));
    assert.deepEqual(await Effect.runPromise(scoped), ["org_a", "org_a", "org_a", "org_a"]);
    // The next run of the same effect starts with what the object holds then.
    assert.deepEqual(await Effect.runPromise(scoped), ["org_b", "org_b", "org_b", "org_b"]);
  }));

const collectGarbage: () => void = (() => {
  const bun = (globalThis as { readonly Bun?: { gc(force: boolean): void } }).Bun;
  if (bun !== undefined) return () => bun.gc(true);
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
})();

test("a scope that stays open keeps no context of the requests that ran in it", () =>
  withRecorder(async (rec) => {
    const requests = 50;
    // No spans here: the recorder keeps every span, and @effect/opentelemetry a span's context with it.
    const kept: WeakRef<OtelContext>[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const serve = async (i: number) => {
          const request = otelPropagation.setBaggage(otelContext.active(), baggageOf({ [PLAN]: `p${i}` }));
          kept.push(new WeakRef(request));
          await otelContext.with(request, () =>
            Effect.runPromiseWith(services)(
              Effect.gen(function* () {
                yield* Effect.sleep("1 millis");
                kept.push(new WeakRef(otelContext.active()));
                assert.equal(yield* getBaggageValue(PLAN), `p${i}`);
              }),
            ),
          );
        };
        yield* Effect.promise(async () => {
          for (let i = 0; i < requests; i++) await serve(i);
        });
        for (let i = 0; i < 5; i++) {
          yield* Effect.sleep("5 millis");
          yield* Effect.sync(collectGarbage);
        }
        const alive = kept.filter((ref) => ref.deref() !== undefined).length;
        // A few may still be on a stack, which a conservative collector does not free.
        assert.ok(alive <= kept.length / 5, `${alive} of ${kept.length} request contexts are still alive`);
        assert.equal(yield* currentTenant(TENANT), "org_a");
      }).pipe(withTenant(TENANT, "org_a"), Effect.provide(layer(rec.telemetry))),
    );
  }));

test("two scopes that keep starting work in each other do not pile up contexts", () =>
  withRecorder(async (rec) => {
    const rounds = 1000;
    const made: WeakRef<OtelContext>[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = Effect.context<never>();
        const scopes = [
          yield* services.pipe(withTenant(TENANT, "org_a")),
          yield* services.pipe(withTenant(TENANT, "org_b")),
        ];
        const active = Effect.sync(() => otelContext.active());
        yield* Effect.sync(() => {
          let current = otelContext.active();
          for (let i = 0; i < rounds; i++) {
            for (const scope of scopes) {
              current = otelContext.with(current, () => Effect.runSyncWith(scope)(active));
              made.push(new WeakRef(current));
            }
          }
        });
        for (let i = 0; i < 5; i++) {
          yield* Effect.sleep("5 millis");
          yield* Effect.sync(collectGarbage);
        }
        const alive = made.filter((ref) => ref.deref() !== undefined).length;
        assert.ok(alive <= made.length / 4, `${alive} of ${made.length} contexts are still alive`);
        // Both scopes are still in use.
        assert.deepEqual(
          scopes.map((scope) => Effect.runSyncWith(scope)(currentTenant(TENANT))),
          ["org_a", "org_b"],
        );
      }).pipe(Effect.provide(layer(rec.telemetry))),
    );
  }));
