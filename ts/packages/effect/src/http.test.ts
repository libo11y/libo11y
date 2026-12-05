/**
 * Effect's own HTTP server tracing over the bridge: a request to an HttpRouter web handler, as a
 * Worker's fetch would run it, carries a W3C traceparent; the server span Effect starts continues
 * that trace, and a log in the route is correlated with it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecorder } from "@libo11y/test";
import { SpanKind } from "@opentelemetry/api";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { layer } from "./index.ts";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_ID = "00f067aa0ba902b7";

test("Effect's HttpServer span continues the inbound traceparent, and route logs join it", async () => {
  const rec = await createRecorder();
  const routes = HttpRouter.add(
    "GET",
    "/items/:id",
    Effect.gen(function* () {
      yield* Effect.log("looking up");
      return HttpServerResponse.text("found");
    }).pipe(Effect.withSpan("items.lookup")),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(Layer.mergeAll(routes, layer(rec.telemetry)));
  try {
    const res = await handler(
      new Request("http://api.test/items/7", { headers: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` } }),
    );
    assert.equal(await res.text(), "found");
    const server = rec.spans().find((s) => s.kind === SpanKind.SERVER);
    assert.ok(
      server,
      `no server span in ${rec
        .spans()
        .map((s) => s.name)
        .join(", ")}`,
    );
    assert.equal(server.spanContext().traceId, TRACE_ID);
    assert.equal(server.parentSpanContext?.spanId, PARENT_ID);
    const lookup = rec.spans().find((s) => s.name === "items.lookup");
    assert.equal(lookup?.parentSpanContext?.spanId, server.spanContext().spanId);
    const log = rec.logs().find((l) => l.body === "looking up");
    assert.equal(log?.traceId, TRACE_ID);
    assert.equal(log?.spanId, lookup?.spanContext().spanId);
  } finally {
    await dispose();
    await rec.shutdown();
  }
});
