/**
 * One scenario, in a process of its own because the context manager and Effect's view of the runtime
 * are both global. Fails by throwing. The second argument is the layer to use, "layer" or
 * "clientLayer"; the third, "hidden" or "present", is whether AsyncResource was hidden by a preload.
 *
 *   server   unscoped work after, beside and woken by a tenant's work, over AsyncLocalStorage
 *   foreign  fibers woken from another request's context, outside any fiber and in a step of one
 *   batch    fibers of several scopes started by one scheduler task
 *   workers  a pool that starts a fiber whenever another one ends
 *   tracer   an application's tracer that changes the context, around the layer's
 *   apps     an application's Supervisor, installed in each way there is
 *   late     clientLayer over a ref that gets server telemetry later
 *   client   clientLayer over a stack context manager, whose outer context changes under a fiber
 *   sql      layer with sql.parentConnectSpans, which has a tracer of its own
 */
import assert from "node:assert/strict";
import { setPropagationConfig } from "@libo11y/core/internal";
import { createRecorder } from "@libo11y/test";
import {
  type Context as OtelContext,
  context as otelContext,
  propagation as otelPropagation,
  ROOT_CONTEXT,
} from "@opentelemetry/api";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Supervisor from "effect/Supervisor";
import * as Tracer from "effect/Tracer";
import {
  clientLayer,
  createTelemetryRef,
  currentTenant,
  getBaggageValue,
  layer,
  withBaggage,
  withTenant,
} from "../index.ts";

const TENANT = "app.tenant";
const PLAN = "app.plan";
const read = Effect.all([currentTenant(TENANT), getBaggageValue(PLAN)]);
const planned = (plan: string, ctx: OtelContext = ROOT_CONTEXT) =>
  otelPropagation.setBaggage(ctx, otelPropagation.createBaggage({ [PLAN]: { value: plan } }));

const [, , scenario, layerName, asyncResource] = process.argv;
assert.equal(
  process.getBuiltinModule("node:async_hooks") === undefined,
  asyncResource === "hidden",
  "AsyncResource is not as the scenario needs it",
);

/** Unscoped work after, beside and woken by a tenant's work. */
const unscoped = Effect.gen(function* () {
  yield* Effect.sleep("1 millis").pipe(withTenant(TENANT, "org_a"));
  assert.deepEqual(yield* read, [undefined, undefined], "after a scope");
  yield* Effect.log("after").pipe(Effect.withSpan("after"));

  const gate = yield* Deferred.make<void>();
  const beside = yield* Effect.forkChild(
    Effect.gen(function* () {
      yield* Deferred.await(gate);
      assert.deepEqual(yield* read, [undefined, undefined], "woken by a scope");
      yield* Effect.sleep("1 millis");
      return yield* read;
    }),
  );
  yield* Effect.yieldNow;
  yield* Deferred.succeed(gate, undefined).pipe(withTenant(TENANT, "org_b"));
  assert.deepEqual(yield* Fiber.join(beside), [undefined, undefined], "after being woken by a scope");
});

const rec = await createRecorder({ baggageAttributes: [TENANT] });

const telemetryLayer =
  layerName === "clientLayer" ? clientLayer(rec.telemetry, { metrics: false }) : layer(rec.telemetry);

const checkUnscoped = () => {
  assert.equal(rec.spans().find((s) => s.name === "after")?.attributes[TENANT], undefined);
  assert.equal(rec.logs().find((l) => l.body === "after")?.attributes[TENANT], undefined);
};

switch (scenario) {
  case "server": {
    await Effect.runPromise(unscoped.pipe(Effect.provide(telemetryLayer)));
    checkUnscoped();
    // A child starts in the context of the step that forks it, whatever services it then has.
    await Effect.runPromise(
      Effect.gen(function* () {
        const outer = yield* Effect.context<never>();
        const child = yield* Effect.forkChild(
          Effect.andThen(Effect.sleep("1 millis"), read).pipe(Effect.provideContext(outer)),
        ).pipe(withTenant(TENANT, "org_a"));
        assert.deepEqual(yield* Fiber.join(child), ["org_a", undefined]);
      }).pipe(Effect.provide(telemetryLayer)),
    );
    break;
  }
  case "sql": {
    await Effect.runPromise(
      unscoped.pipe(Effect.provide(layer(rec.telemetry, { sql: { parentConnectSpans: true } }))),
    );
    checkUnscoped();
    break;
  }
  case "foreign": {
    // Another request's callback wakes the fiber, in a context no fiber made.
    await Effect.runPromise(
      Effect.gen(function* () {
        let wake: (() => void) | undefined;
        const waiting = yield* Effect.forkChild(
          Effect.andThen(
            Effect.callback<void>((resume) => {
              wake = () => resume(Effect.void);
            }),
            read,
          ),
        );
        while (wake === undefined) yield* Effect.sleep("1 millis");
        otelContext.with(planned("other"), () => wake?.());
        assert.deepEqual(yield* Fiber.join(waiting), ["org_a", undefined]);
      }).pipe(withTenant(TENANT, "org_a"), Effect.provide(telemetryLayer)),
    );
    // A request's own context is kept across its async boundaries.
    const services = await Effect.runPromise(Effect.context<never>().pipe(Effect.provide(telemetryLayer)));
    const seen = await Promise.all(
      ["one", "two"].map((plan) =>
        otelContext.with(planned(plan), () =>
          Effect.runPromiseWith(services)(Effect.andThen(Effect.sleep("2 millis"), read)),
        ),
      ),
    );
    assert.deepEqual(seen, [
      [undefined, "one"],
      [undefined, "two"],
    ]);
    // Also when a step of one request wakes the fiber of another.
    const gate = Deferred.makeUnsafe<void>();
    const waiting = otelContext.with(planned("waiting"), () =>
      Effect.runPromiseWith(services)(Effect.andThen(Deferred.await(gate), read)),
    );
    await otelContext.with(planned("waking"), () =>
      Effect.runPromiseWith(services)(
        Effect.andThen(Effect.sleep("1 millis"), Deferred.succeed(gate, undefined)).pipe(
          withTenant(TENANT, "org_b"),
        ),
      ),
    );
    assert.deepEqual(await waiting, [undefined, "waiting"], "woken by another request");
    // Also with the services of a scope that was entered outside the layer.
    const outside = await Effect.runPromise(Effect.context<never>().pipe(withBaggage({ "app.other": "x" })));
    const door = Deferred.makeUnsafe<void>();
    const entered = otelContext.with(planned("waiting"), () =>
      Effect.runPromiseWith(services)(
        Effect.andThen(
          Deferred.await(door),
          Effect.all([read, read.pipe(withBaggage({ "app.more": "y" }))]),
        ).pipe(Effect.provideContext(outside)),
      ),
    );
    await otelContext.with(planned("waking"), () =>
      Effect.runPromiseWith(services)(
        Effect.andThen(Effect.sleep("1 millis"), Deferred.succeed(door, undefined)).pipe(
          withTenant(TENANT, "org_b"),
        ),
      ),
    );
    assert.deepEqual(await entered, [
      [undefined, "waiting"],
      [undefined, "waiting"],
    ]);
    break;
  }
  case "batch": {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const fibers = [
          yield* Effect.forkDetach(read).pipe(withTenant(TENANT, "org_a")),
          yield* Effect.forkDetach(read),
          yield* Effect.forkDetach(read).pipe(withTenant(TENANT, "org_b")),
        ];
        return yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber));
      }).pipe(Effect.provide(telemetryLayer)),
    );
    assert.deepEqual(seen, [
      ["org_a", undefined],
      [undefined, undefined],
      ["org_b", undefined],
    ]);
    break;
  }
  case "workers": {
    const job = (name: string) =>
      Effect.gen(function* () {
        const first = yield* read;
        yield* Effect.log(name).pipe(Effect.withSpan(name));
        yield* Effect.sleep("1 millis");
        return [first, yield* read];
      });
    const wake = Deferred.makeUnsafe<void>();
    const pools = Effect.gen(function* () {
      const jobs = [
        Effect.sleep("2 millis").pipe(withTenant(TENANT, "org_a"), Effect.as([])),
        Effect.sleep("4 millis").pipe(Effect.as([])),
        job("third"),
        job("fourth"),
      ];
      const pool = yield* Effect.forkChild(Effect.all(jobs, { concurrency: 2 }));
      // Here a worker ends in a step of another tenant's fiber, and the next one starts there.
      const gated = yield* Effect.forkChild(
        Effect.all([Deferred.await(wake).pipe(Effect.as([])), job("gated")], { concurrency: 1 }),
      );
      const raced = yield* Effect.forkChild(
        Effect.forEach(
          [0, 1, 2],
          (i) => (i === 0 ? Deferred.await(wake).pipe(Effect.as([])) : job(`raced${i}`)),
          {
            concurrency: 2,
          },
        ),
      );
      yield* Effect.sleep("3 millis");
      yield* Deferred.succeed(wake, undefined).pipe(withTenant(TENANT, "org_b"));
      return [
        ...(yield* Fiber.join(pool)).slice(2),
        ...(yield* Fiber.join(gated)).slice(1),
        ...(yield* Fiber.join(raced)).slice(1),
      ];
    });
    const seen = await otelContext.with(planned("own"), () =>
      Effect.runPromise(pools.pipe(Effect.provide(telemetryLayer))),
    );
    assert.equal(seen.length, 5);
    for (const of of seen) {
      assert.deepEqual(of, [
        [undefined, "own"],
        [undefined, "own"],
      ]);
    }
    for (const name of ["third", "fourth", "gated", "raced1", "raced2"]) {
      assert.equal(rec.spans().find((span) => span.name === name)?.attributes[TENANT], undefined, name);
      assert.equal(rec.logs().find((log) => log.body === name)?.attributes[TENANT], undefined, name);
    }
    break;
  }
  case "tracer": {
    const wrapped = getBaggageValue("app.wrapped");
    const own: Tracer.Tracer["context"] & {} = (primitive, fiber) =>
      primitive["~effect/Effect/evaluate"](fiber);
    const around = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.withFiber<A, E, R>((fiber) => {
        const base = fiber.getRef(Tracer.Tracer);
        const mark = () => {
          const active = otelContext.active();
          const baggage = otelPropagation.getBaggage(active) ?? otelPropagation.createBaggage();
          return otelPropagation.setBaggage(active, baggage.setEntry("app.wrapped", { value: "yes" }));
        };
        return Effect.provideService(
          effect,
          Tracer.Tracer,
          Tracer.make({
            span: (options) => otelContext.with(mark(), () => base.span(options)),
            context: (primitive, current) =>
              otelContext.with(mark(), () => (base.context ?? own)(primitive, current)),
          }),
        );
      });
    const both = Effect.all([wrapped, currentTenant(TENANT)]);
    const twice = Effect.all([both, Effect.andThen(Effect.sleep("1 millis"), both)]);
    await Effect.runPromise(
      Effect.gen(function* () {
        assert.deepEqual(yield* twice.pipe(around), [
          ["yes", undefined],
          ["yes", undefined],
        ]);
        assert.deepEqual(yield* twice.pipe(around, withTenant(TENANT, "org_a")), [
          ["yes", "org_a"],
          ["yes", "org_a"],
        ]);
        assert.deepEqual(yield* twice.pipe(withTenant(TENANT, "org_a"), around), [
          ["yes", "org_a"],
          ["yes", "org_a"],
        ]);
        assert.deepEqual(yield* both, [undefined, undefined]);
        yield* unscoped.pipe(around);
        // A tracer that only starts spans.
        yield* unscoped.pipe((effect) =>
          Effect.withFiber((fiber) => {
            const base = fiber.getRef(Tracer.Tracer);
            return Effect.provideService(
              effect,
              Tracer.Tracer,
              Tracer.make({ span: (options) => base.span(options) }),
            );
          }),
        );
        // The application still finds its own tracer, and can take it out again.
        const mine = Tracer.make({
          span: (options) => Tracer.nativeTracer.span(options),
          context: (primitive, fiber) => primitive["~effect/Effect/evaluate"](fiber),
        });
        const theirs = Effect.andThen(Effect.yieldNow, Effect.service(Tracer.Tracer));
        assert.equal(yield* theirs.pipe(Effect.provideService(Tracer.Tracer, mine)), mine);
        const outer = yield* theirs;
        const scope = yield* Scope.make();
        yield* Effect.gen(function* () {
          yield* Effect.updateServiceScoped(Tracer.Tracer, () => mine);
          assert.equal(yield* theirs, mine);
          yield* Scope.close(scope, Exit.void);
          assert.equal(yield* theirs, outer);
        }).pipe(Scope.provide(scope));
      }).pipe(Effect.provide(telemetryLayer)),
    );
    break;
  }
  case "apps": {
    const forks = Effect.gen(function* () {
      const fibers = [
        yield* Effect.forkDetach(read).pipe(withTenant(TENANT, "org_a")),
        yield* Effect.forkDetach(read),
        yield* Effect.forkDetach(read),
      ];
      return yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber));
    });
    let starts = 0;
    const app: Supervisor.Supervisor = {
      onStart: () => {
        starts++;
      },
      onEnd: () => {},
      onBlock: () => {},
      onUnblock: () => {},
    };
    const theirs = Supervisor.layer(app);
    const compositions: Record<string, Effect.Effect<unknown>> = {
      "ours first": forks.pipe(Effect.provide(Layer.mergeAll(telemetryLayer, theirs))),
      "theirs first": forks.pipe(Effect.provide(Layer.mergeAll(theirs, telemetryLayer))),
      "ours over theirs": forks.pipe(Effect.provide(Layer.provideMerge(telemetryLayer, theirs))),
      "theirs over ours": forks.pipe(Effect.provide(Layer.provideMerge(theirs, telemetryLayer))),
      "a service inside": forks.pipe(
        Effect.provideService(Supervisor.Supervisor, app),
        Effect.provide(telemetryLayer),
      ),
    };
    for (const [name, effect] of Object.entries(compositions)) {
      starts = 0;
      assert.deepEqual(
        await Effect.runPromise(effect),
        [
          ["org_a", undefined],
          [undefined, undefined],
          [undefined, undefined],
        ],
        name,
      );
      assert.ok(starts >= 3, `${name}: the application's Supervisor saw ${starts} fibers start`);
    }
    // Services captured in the layer do not replace the application's Supervisor.
    starts = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Effect.andThen(Effect.yieldNow, Effect.context<never>());
        yield* Effect.gen(function* () {
          assert.equal(yield* Effect.andThen(Effect.yieldNow, Effect.service(Supervisor.Supervisor)), app);
          yield* Fiber.join(yield* Effect.forkChild(Effect.yieldNow));
        }).pipe(Effect.provideContext(captured), Effect.provideService(Supervisor.Supervisor, app));
      }).pipe(Effect.provide(telemetryLayer)),
    );
    assert.equal(starts, 1, "with captured services");
    // Nothing of ours stays with a fiber that has left the layer.
    const services = Effect.all([Effect.service(Tracer.Tracer), Effect.service(Supervisor.Supervisor)]);
    const hook = Effect.withFiber((fiber) => Effect.succeed(fiber.cache.tracerContext));
    const [before, , after, , left] = await Effect.runPromise(
      Effect.all([services, forks.pipe(Effect.provide(telemetryLayer)), services, Effect.yieldNow, hook]),
    );
    assert.equal(left, undefined);
    assert.equal(after[0], before[0]);
    assert.equal(after[1], undefined);
    break;
  }
  case "late": {
    const ref = createTelemetryRef();
    const services = await Effect.runPromise(
      Effect.context<never>().pipe(Effect.provide(clientLayer(ref, { metrics: false }))),
    );
    const gate = Deferred.makeUnsafe<void>();
    // Started before the telemetry is there.
    const waiting = otelContext.with(planned("waiting"), () =>
      Effect.runPromiseWith(services)(
        Effect.gen(function* () {
          yield* Deferred.await(gate);
          const child = yield* Effect.forkChild(read);
          return [yield* read, yield* Fiber.join(child)];
        }),
      ),
    );
    ref.set(rec.telemetry);
    await otelContext.with(planned("waking"), () =>
      Effect.runPromiseWith(services)(
        Effect.andThen(Effect.sleep("1 millis"), Deferred.succeed(gate, undefined)).pipe(
          withTenant(TENANT, "org_b"),
        ),
      ),
    );
    assert.deepEqual(await waiting, [
      [undefined, "waiting"],
      [undefined, "waiting"],
    ]);
    break;
  }
  case "client": {
    // This is what @libo11y/web's setup says of its telemetry.
    setPropagationConfig(rec.telemetry, {
      runtime: "browser",
      isRecording: () => true,
      shouldPropagate: () => true,
      isIgnored: () => false,
    });
    // As in a browser: a context is active only while the function given to with runs.
    let current: OtelContext = ROOT_CONTEXT;
    const setOuter = (ctx: OtelContext) => {
      current = ctx;
    };
    otelContext.disable();
    otelContext.setGlobalContextManager({
      active: () => current,
      with: (ctx, fn, thisArg, ...args) => {
        const before = current;
        current = ctx;
        try {
          return fn.call(thisArg as ThisParameterType<typeof fn>, ...args);
        } finally {
          current = before;
        }
      },
      bind: (_ctx, target) => target,
      enable() {
        return this;
      },
      disable() {
        return this;
      },
    });
    const ref = createTelemetryRef();
    const browserLayer = clientLayer(ref, { metrics: false });
    // A fiber that was waiting before the telemetry loaded, and that a tenant's step then wakes.
    const early = await Effect.runPromise(Effect.context<never>().pipe(Effect.provide(browserLayer)));
    const gate = Deferred.makeUnsafe<void>();
    const waiting = Effect.runPromiseWith(early)(Effect.andThen(Deferred.await(gate), read));
    ref.set(rec.telemetry);
    await Effect.runPromiseWith(early)(Deferred.succeed(gate, undefined).pipe(withTenant(TENANT, "org_b")));
    assert.deepEqual(await waiting, [undefined, undefined], "waiting before the telemetry loaded");
    // A pool starts its next worker in the step of a tenant that ends the last one.
    const slot = Deferred.makeUnsafe<void>();
    const work = [
      Deferred.await(slot),
      Effect.sleep("6 millis"),
      read.pipe(Effect.tap(() => Effect.log("pooled").pipe(Effect.withSpan("pooled")))),
    ] as const;
    const pool = Effect.all(work, { concurrency: 2 });
    const [pooled] = await Effect.runPromiseWith(early)(
      Effect.all(
        [
          pool,
          Effect.sleep("2 millis").pipe(
            Effect.andThen(Deferred.succeed(slot, undefined)),
            withTenant(TENANT, "org_b"),
          ),
        ],
        { concurrency: "unbounded" },
      ),
    );
    assert.deepEqual(pooled[2], [undefined, undefined], "started by a pool in a tenant's step");
    assert.equal(rec.spans().find((span) => span.name === "pooled")?.attributes[TENANT], undefined);
    assert.equal(rec.logs().find((log) => log.body === "pooled")?.attributes[TENANT], undefined);
    // One that enters the layer in the step that wakes it.
    const door = Deferred.makeUnsafe<void>();
    const entering = Effect.runPromise(
      Effect.andThen(Deferred.await(door), read.pipe(Effect.provideContext(early))),
    );
    await Effect.runPromiseWith(early)(Deferred.succeed(door, undefined).pipe(withTenant(TENANT, "org_b")));
    assert.deepEqual(await entering, [undefined, undefined], "entering the layer when woken");
    await Effect.runPromise(unscoped.pipe(Effect.provide(browserLayer)));
    checkUnscoped();
    // What becomes active around the fiber, such as a user action, still reaches it.
    await Effect.runPromise(
      Effect.gen(function* () {
        assert.deepEqual(yield* read, [undefined, undefined]);
        setTimeout(() => setOuter(planned("action")), 2);
        yield* Effect.sleep("10 millis");
        assert.deepEqual(yield* read, [undefined, "action"]);
      }).pipe(Effect.provide(browserLayer)),
    );
    setOuter(ROOT_CONTEXT);
    // A fiber started in a scope's step, without the scope's own services, and then woken by it.
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        yield* Effect.gen(function* () {
          const inStep = yield* Effect.sync(() => Effect.runSyncWith(services)(read));
          assert.deepEqual(inStep, ["org_a", undefined], "a run inside a step left it");
          const gate = yield* Deferred.make<void>();
          const other = yield* Effect.sync(() =>
            Effect.runForkWith(services)(Effect.andThen(Deferred.await(gate), read)),
          );
          yield* Deferred.succeed(gate, undefined);
          assert.deepEqual(
            yield* Fiber.join(other),
            [undefined, undefined],
            "woken by the scope it started in",
          );
        }).pipe(withTenant(TENANT, "org_a"));
      }).pipe(Effect.provide(browserLayer)),
    );
    break;
  }
  default:
    throw new Error(`unknown scenario ${scenario}`);
}
await rec.shutdown();
