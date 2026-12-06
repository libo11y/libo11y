/**
 * The Effect Worker workerd.test.ts runs: an Effect HttpRouter app served through
 * HttpRouter.toWebHandler, wrapped in instrument({ serve: false }) so Effect's HttpServer owns
 * its server spans while @libo11y/workers handles isolate setup and waitUntil flushing (with
 * setup()'s flush-on-change metricsFlushIntervalMillis: 0 default).
 *
 * - GET /items/:id starts an items.lookup span, logs "looking up", and increments effect.lookups.
 * - GET /readonly answers without mutating any metric (proving snapshot-diffing skips /v1/metrics).
 */
import { layer } from "@libo11y/effect";
import * as Effect from "effect/Effect";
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
