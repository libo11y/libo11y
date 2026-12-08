import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCarrier, serializeCarrier } from "@libo11y/core";
import { createRecorder } from "@libo11y/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import {
  captureContext,
  currentTenant,
  httpClientLayer,
  layer,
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
