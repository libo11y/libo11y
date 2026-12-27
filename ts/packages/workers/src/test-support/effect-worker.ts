/**
 * The Effect Worker workerd.test.ts runs: an Effect HttpRouter app served through
 * HttpRouter.toWebHandler, wrapped in instrument({ serve: false }) so Effect's HttpServer owns
 * its server spans while @libo11y/workers handles isolate setup and waitUntil flushing (with
 * setup()'s flush-on-change metricsFlushIntervalMillis: 0 default).
 *
 * - GET /items/:id starts an items.lookup span, logs "looking up", and increments effect.lookups.
 * - GET /readonly answers without mutating any metric (proving snapshot-diffing skips /v1/metrics).
 * - GET /tenant/:id answers the tenant inside a scope, after it, and in a fiber the scope woke.
 */
import { currentTenant, layer, withTenant } from "@libo11y/effect";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import { instrument, setup, type Telemetry, type WaitUntil, type WorkersOptions } from "../index.ts";

interface Env {
  readonly [key: string]: unknown;
}

const lookups = Metric.counter("effect.lookups", { incremental: true });

const routes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/items/:id",
    Effect.gen(function* () {
      yield* Effect.log("looking up");
      yield* Metric.update(lookups, 1);
      return HttpServerResponse.text("found");
    }).pipe(Effect.withSpan("items.lookup")),
  ),
  HttpRouter.add(
    "GET",
    "/readonly",
    Effect.succeed(HttpServerResponse.text("read-only")).pipe(Effect.withSpan("items.readonly")),
  ),
  HttpRouter.add(
    "GET",
    "/tenant/:id",
    Effect.gen(function* () {
      const { id } = yield* HttpRouter.params;
      const tenant = currentTenant("app.tenant");
      const gate = yield* Deferred.make<void>();
      const beside = yield* Effect.forkChild(Effect.andThen(Deferred.await(gate), tenant));
      const inside = yield* Effect.sleep("5 millis").pipe(
        Effect.andThen(tenant),
        Effect.tap(() => Deferred.succeed(gate, undefined)),
        withTenant("app.tenant", id),
      );
      const after = yield* tenant;
      yield* Effect.sleep("1 millis");
      const seen = [inside, after, yield* tenant, yield* Fiber.join(beside)];
      return HttpServerResponse.text(seen.map((value) => value ?? "none").join(" "));
    }),
  ),
);

let app: { readonly handler: (request: Request) => Promise<Response> } | undefined;

function appFor(telemetry: Telemetry): (request: Request) => Promise<Response> {
  app ??= HttpRouter.toWebHandler(Layer.mergeAll(routes, layer(telemetry)), { disableLogger: true });
  return app.handler;
}

function workerOptions(env: Env): WorkersOptions {
  return {
    serviceName: "workerd-effect",
    environment: "test",
    console: false,
    env,
  };
}

const handler: { fetch(request: Request, env: Env, ctx: WaitUntil): Promise<Response> } = {
  async fetch(request, env) {
    // Memoized: returns the telemetry already built by instrument().
    const telemetry = await setup(workerOptions(env));
    return appFor(telemetry)(request);
  },
};

const worker: typeof handler = instrument(handler, {
  serve: false,
  options: workerOptions,
});
export default worker;
