/**
 * The Effect bridge over the @libo11y/test recorder: Effect spans become exported OpenTelemetry
 * spans with their parents, Effect logs are correlated, annotated and redacted, Effect metrics reach
 * the meter provider with exemplars, and layerScoped owns its telemetry.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Telemetry } from "@libo11y/core";
import { createRecorder, type Recorder } from "@libo11y/test";
import { SpanKind, trace } from "@opentelemetry/api";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import { flush, Libo11yTelemetry, layer, layerScoped } from "./index.ts";

async function withRecorder(fn: (rec: Recorder) => Promise<void>): Promise<void> {
  const rec = await createRecorder();
  try {
    await fn(rec);
  } finally {
    await rec.shutdown();
  }
}

function run<A, E>(
  rec: Recorder,
  program: Effect.Effect<A, E, never>,
  options?: Parameters<typeof layer>[1],
): Promise<A> {
  return Effect.runPromise(Effect.provide(program, layer(rec.telemetry, options)));
}

test("an Effect span becomes an exported span, a child of its Effect parent", () =>
  withRecorder(async (rec) => {
    await run(
      rec,
      Effect.void.pipe(
        Effect.tap(() => Effect.annotateCurrentSpan("order.id", "o-1")),
        Effect.withSpan("child", { kind: "client" }),
        Effect.withSpan("parent"),
      ),
    );
    const spans = rec.spans();
    const parent = spans.find((s) => s.name === "parent");
    const child = spans.find((s) => s.name === "child");
    assert.ok(parent && child);
    assert.equal(child.spanContext().traceId, parent.spanContext().traceId);
    assert.equal(child.parentSpanContext?.spanId, parent.spanContext().spanId);
    assert.equal(child.kind, SpanKind.CLIENT);
    assert.equal(child.attributes["order.id"], "o-1");
    assert.equal(child.instrumentationScope.name, "effect");
  }));

test("an Effect span started inside an active OpenTelemetry span joins its trace", () =>
  withRecorder(async (rec) => {
    const tracer = rec.telemetry.tracerProvider.getTracer("outer");
    await tracer.startActiveSpan("http.server", async (outer) => {
      try {
        await run(rec, Effect.withSpan(Effect.void, "handler"));
      } finally {
        outer.end();
      }
    });
    const outer = rec.spans().find((s) => s.name === "http.server");
    const handler = rec.spans().find((s) => s.name === "handler");
    assert.equal(handler?.parentSpanContext?.spanId, outer?.spanContext().spanId);
    assert.equal(handler?.spanContext().traceId, outer?.spanContext().traceId);
  }));

test("a failed Effect span records the error and ERROR status", () =>
  withRecorder(async (rec) => {
    const exit = await Effect.runPromiseExit(
      Effect.provide(
        Effect.withSpan(Effect.fail(new RangeError("bad input")), "failing"),
        layer(rec.telemetry),
      ),
    );
    assert.ok(Exit.isFailure(exit));
    const span = rec.spans().find((s) => s.name === "failing");
    assert.equal(span?.status.code, 2);
    assert.ok(span?.events.some((e) => e.name === "exception"));
  }));

test("Effect.log in a span is correlated, carries annotations and log spans, and is redacted", () =>
  withRecorder(async (rec) => {
    await run(
      rec,
      Effect.log("charged", 42).pipe(
        Effect.annotateLogs({
          "order.id": "o-7",
          cart: { items: 3 },
          "device.id": "d-123",
          "http.request.header.authorization": "Bearer secret",
        }),
        Effect.withLogSpan("checkout"),
        Effect.withSpan("charge"),
      ),
    );
    const span = rec.spans().find((s) => s.name === "charge");
    const [log] = rec.logs();
    assert.ok(span && log);
    assert.equal(log.body, "charged 42");
    assert.equal(log.level, "info");
    assert.equal(log.traceId, span.spanContext().traceId);
    assert.equal(log.spanId, span.spanContext().spanId);
    assert.equal(log.attributes["order.id"], "o-7");
    assert.deepEqual(log.attributes.cart, { items: 3 });
    assert.equal(typeof log.attributes["effect.log_span.checkout"], "number");
    assert.equal(log.attributes["device.id"], undefined, "PII is dropped by default");
    assert.equal(
      log.attributes["http.request.header.authorization"],
      undefined,
      "a secret is always dropped",
    );
    rec.assertCorrelated();
    // The policy counted the secret it dropped, which the harness reports as the violation it is.
    await assert.rejects(rec.assertConforms(), /secret-classified attributes on logs/);
  }));

test("levels map one to one, and a cause becomes exception attributes", () =>
  withRecorder(async (rec) => {
    await run(
      rec,
      Effect.gen(function* () {
        yield* Effect.logWarning("careful");
        yield* Effect.logError("failed", Cause.fail(new TypeError("boom")));
        yield* Effect.logFatal("gone");
      }),
    );
    const logs = rec.logs();
    assert.deepEqual(
      logs.map((l) => [l.body, l.level]),
      [
        ["careful", "warn"],
        ["failed", "error"],
        ["gone", "fatal"],
      ],
    );
    assert.equal(logs[1]?.attributes["exception.type"], "TypeError");
    assert.equal(logs[1]?.attributes["exception.message"], "boom");
  }));

test("the libo11y logger replaces Effect's loggers by default, and merge keeps them", () =>
  withRecorder(async (rec) => {
    const seen: unknown[] = [];
    const other = Logger.layer([Logger.make((o) => void seen.push(o.message))]);
    const program = Effect.log("hello");
    await Effect.runPromise(program.pipe(Effect.provide(layer(rec.telemetry)), Effect.provide(other)));
    assert.equal(seen.length, 0, "replaced");
    await Effect.runPromise(
      program.pipe(Effect.provide(layer(rec.telemetry, { logger: "merge" })), Effect.provide(other)),
    );
    assert.equal(seen.length, 1, "merged");
    await Effect.runPromise(
      program.pipe(Effect.provide(layer(rec.telemetry, { logger: "none" })), Effect.provide(other)),
    );
    assert.equal(seen.length, 2, "left alone");
    assert.equal(rec.logs().length, 2);
  }));

test("Effect metrics reach the meter provider, with an exemplar from the Effect span", () =>
  withRecorder(async (rec) => {
    const orders = Metric.counter("effect.orders", { description: "Orders.", incremental: true });
    const latency = Metric.histogram("effect.latency", { boundaries: [10, 100] });
    const depth = Metric.gauge("effect.queue.depth");
    const outcomes = Metric.frequency("effect.outcome");
    await run(
      rec,
      Effect.gen(function* () {
        yield* Effect.log("ordered");
        yield* Metric.update(orders, 2);
        yield* Metric.update(Metric.withAttributes(orders, { "payment.method": "card" }), 1);
        yield* Metric.update(latency, 42);
        yield* Metric.update(depth, 7);
        yield* Metric.update(outcomes, "ok");
      }).pipe(Effect.withSpan("order")),
    );
    const names = await rec.metricNames();
    for (const name of ["effect.orders", "effect.latency", "effect.queue.depth", "effect.outcome"]) {
      assert.ok(names.includes(name), `${name} is missing from ${names.join(", ")}`);
    }
    const collected = await rec.metrics();
    const metric = (name: string) =>
      collected.scopeMetrics.flatMap((s) => s.metrics).find((m) => m.descriptor.name === name);
    const counter = metric("effect.orders");
    assert.equal(counter?.descriptor.description, "Orders.");
    const values = counter?.dataPoints.map((p) => [p.attributes["payment.method"], p.value]);
    assert.deepEqual(
      new Map(values as [unknown, unknown][]),
      new Map([
        [undefined, 2],
        ["card", 1],
      ]),
    );
    const histogram = metric("effect.latency")?.dataPoints[0]?.value as { buckets: { boundaries: number[] } };
    assert.deepEqual(histogram.buckets.boundaries, [10, 100]);
    assert.equal(metric("effect.queue.depth")?.dataPoints[0]?.value, 7);
    assert.equal(metric("effect.outcome")?.dataPoints[0]?.attributes.key, "ok");
    await rec.assertTriangle({ metric: "effect.orders" });
  }));

test("layerScoped sets telemetry up, provides it, and shuts it down when the scope closes", () =>
  withRecorder(async (rec) => {
    let shutdowns = 0;
    const owned: Telemetry = Object.create(rec.telemetry, {
      shutdown: {
        value: (opts?: Parameters<Telemetry["shutdown"]>[0]) => {
          shutdowns++;
          return rec.telemetry.shutdown(opts);
        },
      },
    });
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const telemetry = yield* Libo11yTelemetry;
        assert.equal(telemetry, owned);
        yield* Effect.withSpan(Effect.log("scoped"), "scoped");
        assert.equal(shutdowns, 0);
        return yield* flush;
      }).pipe(Effect.provide(layerScoped(async () => owned))),
    );
    assert.deepEqual(report, { ok: true, errors: [] });
    assert.equal(shutdowns, 1);
    assert.ok(rec.spans().some((s) => s.name === "scoped"));
  }));

test("layerScoped fails the layer when setup rejects", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.void.pipe(Effect.provide(layerScoped(() => Promise.reject(new Error("no service name"))))),
  );
  assert.ok(Exit.isFailure(exit));
});

test("a log outside any span is still written, uncorrelated", () =>
  withRecorder(async (rec) => {
    await run(rec, Effect.log("plain"));
    const [log] = rec.logs();
    assert.equal(log?.body, "plain");
    assert.equal(log?.traceId, undefined);
    assert.equal(trace.getActiveSpan(), undefined);
  }));

test("layer composes with other layers", () =>
  withRecorder(async (rec) => {
    const both = Layer.merge(layer(rec.telemetry), Layer.empty);
    await Effect.runPromise(Effect.provide(Effect.withSpan(Effect.log("x"), "composed"), both));
    assert.equal(rec.logs()[0]?.spanId, rec.spans()[0]?.spanContext().spanId);
  }));

test("a layer built per invocation shares one registry: gauges are not registered twice", () =>
  withRecorder(async (rec) => {
    const depth = Metric.gauge("effect.depth");
    for (const n of [1, 2, 3]) await run(rec, Metric.update(depth, n));
    const collected = await rec.metrics();
    const gauge = collected.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === "effect.depth");
    assert.deepEqual(
      gauge?.dataPoints.map((p) => p.value),
      [3],
    );
  }));

test("sql.parentConnectSpans defaults to false and re-parents sql.connect onto active span when true", () =>
  withRecorder(async (rec) => {
    // Default (false): sql.connect stays a detached root span and Statement.SpanPropagationEnabled is false.
    const defaultProp = await run(
      rec,
      Effect.gen(function* () {
        yield* Effect.withSpan(Effect.void, "sql.connect", { root: true });
        return yield* Statement.SpanPropagationEnabled;
      }).pipe(Effect.withSpan("req.default")),
    );
    assert.equal(defaultProp, false);
    const defaultConnect = rec.spans().find((s) => s.name === "sql.connect");
    assert.equal(defaultConnect?.parentSpanContext, undefined);

    // Opt-in (true): sql.connect re-parents onto active span, skips DisablePropagation, and
    // leaves unrelated root spans untouched.
    const optInProp = await run(
      rec,
      Effect.gen(function* () {
        yield* Effect.withSpan(Effect.void, "sql.connect", { root: true });
        yield* Effect.withSpan(Effect.void, "sql.connect", { root: true }).pipe(
          Effect.withSpan("internal.disabled", {
            annotations: Context.make(Tracer.DisablePropagation, true),
          }),
        );
        yield* Effect.withSpan(Effect.void, "other.root", { root: true });
        return yield* Statement.SpanPropagationEnabled;
      }).pipe(Effect.withSpan("req.parented")),
      { sql: { parentConnectSpans: true } },
    );
    assert.equal(optInProp, true);

    const reqParented = rec.spans().find((s) => s.name === "req.parented");
    const parentedConnects = rec
      .spans()
      .filter((s) => s.name === "sql.connect" && s.parentSpanContext !== undefined);
    const otherRoot = rec.spans().find((s) => s.name === "other.root");
    assert.ok(reqParented !== undefined);
    assert.equal(parentedConnects.length, 2);
    for (const conn of parentedConnects) {
      assert.equal(conn.spanContext().traceId, reqParented.spanContext().traceId);
      assert.equal(conn.parentSpanContext?.spanId, reqParented.spanContext().spanId);
    }
    assert.equal(otherRoot?.parentSpanContext, undefined);
  }));

test("logger walks past Tracer.DisablePropagation spans to the outer propagated span or none", () =>
  withRecorder(async (rec) => {
    await run(
      rec,
      Effect.gen(function* () {
        // Nested inside an active outer span: must correlate with outer span, never "noop".
        yield* Effect.log("inside-disabled-nested").pipe(
          Effect.withSpan("disabled.inner", {
            annotations: Context.make(Tracer.DisablePropagation, true),
          }),
          Effect.withSpan("outer.propagated"),
        );
        // Standalone disabled span with no outer span: must remain uncorrelated.
        yield* Effect.log("inside-disabled-standalone").pipe(
          Effect.withSpan("disabled.standalone", {
            annotations: Context.make(Tracer.DisablePropagation, true),
          }),
        );
        // Inside withTracerEnabled(false) nested in outer span: Effect creates a noopSpan with
        // DisablePropagation; log must walk past it to outer span.
        yield* Effect.log("inside-tracer-disabled").pipe(
          Effect.withSpan("untraced.inner"),
          Effect.withTracerEnabled(false),
          Effect.withSpan("outer.enabled"),
        );
      }),
    );

    const outerPropagated = rec.spans().find((s) => s.name === "outer.propagated");
    const outerEnabled = rec.spans().find((s) => s.name === "outer.enabled");
    const nestedLog = rec.logs().find((l) => l.body === "inside-disabled-nested");
    const standaloneLog = rec.logs().find((l) => l.body === "inside-disabled-standalone");
    const tracerDisabledLog = rec.logs().find((l) => l.body === "inside-tracer-disabled");

    assert.ok(outerPropagated && outerEnabled && nestedLog && standaloneLog && tracerDisabledLog);
    assert.equal(nestedLog.traceId, outerPropagated.spanContext().traceId);
    assert.equal(nestedLog.spanId, outerPropagated.spanContext().spanId);
    assert.equal(standaloneLog.traceId, undefined);
    assert.equal(standaloneLog.spanId, undefined);
    assert.equal(tracerDisabledLog.traceId, outerEnabled.spanContext().traceId);
    assert.equal(tracerDisabledLog.spanId, outerEnabled.spanContext().spanId);
  }));
