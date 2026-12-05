/**
 * The Effect Worker workerd.test.ts runs: an Effect HttpRouter app served through
 * HttpRouter.toWebHandler, reported to the isolate's telemetry through @libo11y/effect, flushed
 * through waitUntil after every request. Effect's HttpServer starts the server span from the
 * inbound traceparent; the route adds a span, a log and a counter.
 */
import { layer } from "@libo11y/effect";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import { scheduleFlush, setup, type Telemetry, type WaitUntil } from "../index.ts";

interface Env {
  readonly [key: string]: unknown;
}

const lookups = Metric.counter("effect.lookups", { incremental: true });

const routes = HttpRouter.add(
  "GET",
  "/items/:id",
  Effect.gen(function* () {
    yield* Effect.log("looking up");
    yield* Metric.update(lookups, 1);
    return HttpServerResponse.text("found");
  }).pipe(Effect.withSpan("items.lookup")),
);

let app: { readonly handler: (request: Request) => Promise<Response> } | undefined;

function appFor(telemetry: Telemetry): (request: Request) => Promise<Response> {
  app ??= HttpRouter.toWebHandler(Layer.mergeAll(routes, layer(telemetry)), { disableLogger: true });
  return app.handler;
}

const worker: { fetch(request: Request, env: Env, ctx: WaitUntil): Promise<Response> } = {
  async fetch(request, env, ctx) {
    const telemetry = await setup({
      serviceName: "workerd-effect",
      environment: "test",
      console: false,
      metricsFlushIntervalMillis: 0,
      env,
    });
    try {
      return await appFor(telemetry)(request);
    } finally {
      scheduleFlush(ctx, telemetry);
    }
  },
};
export default worker;
