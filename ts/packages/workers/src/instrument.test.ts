/**
 * instrument over the @libo11y/test recorder, as a consumer's own tests would run it: the server
 * span continues the inbound traceparent, queue and scheduled get their spans, a throw is recorded
 * and rethrown, and every invocation hands a flush to waitUntil.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecorder } from "@libo11y/test";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { WaitUntil } from "./flush.ts";
import { instrument } from "./instrument.ts";

interface Env {
  readonly NAME: string;
}

const ENV: Env = { NAME: "test" };
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_ID = "00f067aa0ba902b7";

function context(): WaitUntil & { readonly waited: Promise<unknown>[] } {
  const waited: Promise<unknown>[] = [];
  return { waited, waitUntil: (p) => waited.push(p) };
}

test("fetch runs inside a server span that continues the inbound traceparent", async () => {
  const rec = await createRecorder();
  try {
    let inner: string | undefined;
    const worker = instrument(
      {
        async fetch(request: Request, env: Env) {
          inner = trace.getActiveSpan()?.spanContext().traceId;
          rec.telemetry.logger.info("in handler", { "env.name": env.NAME });
          return new Response(`hello ${new URL(request.url).pathname}`);
        },
      },
      { telemetry: () => rec.telemetry, serve: { route: () => "/items/:id" } },
    );
    const ctx = context();
    const res = await worker.fetch?.(
      new Request("https://api.test/items/7", {
        headers: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` },
      }),
      ENV,
      ctx,
    );
    assert.equal(await res?.text(), "hello /items/7");
    await Promise.all(ctx.waited);
    assert.equal(ctx.waited.length, 1, "one flush through waitUntil");

    const [span] = rec.spans();
    assert.ok(span);
    assert.equal(span.name, "GET /items/:id");
    assert.equal(span.kind, SpanKind.SERVER);
    assert.equal(span.spanContext().traceId, TRACE_ID);
    assert.equal(span.parentSpanContext?.spanId, PARENT_ID);
    assert.equal(span.attributes["http.route"], "/items/:id");
    assert.equal(span.attributes["http.response.status_code"], 200);
    assert.equal(inner, TRACE_ID);
    rec.assertCorrelated();
    assert.equal(rec.logs()[0]?.traceId, TRACE_ID);
    assert.ok((await rec.metricNames()).includes("http.server.request.duration"));
  } finally {
    await rec.shutdown();
  }
});

test("queue gets a consumer span with the messaging attributes, and a throw is recorded and rethrown", async () => {
  const rec = await createRecorder();
  try {
    const worker = instrument(
      {
        async queue(batch: { queue: string; messages: readonly unknown[] }) {
          if (batch.messages.length > 1) throw new RangeError("too many");
        },
      },
      { telemetry: () => rec.telemetry },
    );
    const ctx = context();
    await worker.queue?.({ queue: "jobs", messages: [{ id: 1 }] }, ENV, ctx);
    await assert.rejects(
      worker.queue?.({ queue: "jobs", messages: [1, 2] }, ENV, ctx) as Promise<void>,
      RangeError,
    );
    await Promise.all(ctx.waited);
    assert.equal(ctx.waited.length, 2);
    const [ok, failed] = rec.spans();
    assert.equal(ok?.name, "process jobs");
    assert.equal(ok?.kind, SpanKind.CONSUMER);
    assert.equal(ok?.attributes["messaging.destination.name"], "jobs");
    assert.equal(ok?.attributes["messaging.operation.type"], "process");
    assert.equal(ok?.attributes["messaging.batch.message_count"], 1);
    assert.equal(ok?.status.code, SpanStatusCode.UNSET);
    assert.equal(failed?.status.code, SpanStatusCode.ERROR);
    assert.equal(failed?.attributes["error.type"], "RangeError");
    assert.equal(failed?.events[0]?.name, "exception");
  } finally {
    await rec.shutdown();
  }
});

test("scheduled gets a span with the cron and the scheduled time", async () => {
  const rec = await createRecorder();
  try {
    let ran = false;
    const worker = instrument(
      {
        scheduled() {
          ran = true;
        },
      },
      { telemetry: () => rec.telemetry },
    );
    const ctx = context();
    await worker.scheduled?.({ cron: "*/5 * * * *", scheduledTime: Date.UTC(2026, 11, 5) }, ENV, ctx);
    assert.ok(ran);
    await Promise.all(ctx.waited);
    const [span] = rec.spans();
    assert.equal(span?.name, "scheduled */5 * * * *");
    assert.equal(span?.attributes["faas.trigger"], "timer");
    assert.equal(span?.attributes["faas.cron"], "*/5 * * * *");
    assert.equal(span?.attributes["faas.time"], "2026-12-05T00:00:00.000Z");
  } finally {
    await rec.shutdown();
  }
});

test("when setup fails, the handler runs without telemetry and other members pass through", async () => {
  const warnings: unknown[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args[0]);
  try {
    const email = (): string => "email";
    const worker = instrument(
      {
        fetch: () => new Response("plain"),
        email,
      },
      { options: () => ({ environment: "test", hermetic: true, console: false }) },
    );
    const ctx = context();
    assert.equal(await (await worker.fetch?.(new Request("https://x.test/"), ENV, ctx))?.text(), "plain");
    assert.equal(await (await worker.fetch?.(new Request("https://x.test/"), ENV, ctx))?.text(), "plain");
    assert.equal(ctx.waited.length, 0);
    assert.equal(worker.email, email);
    assert.equal(warnings.length, 1, "warned once per isolate");
    assert.match(String(warnings[0]), /telemetry is off/);
  } finally {
    console.warn = warn;
  }
});
