/**
 * instrument over the @libo11y/test recorder, as a consumer's own tests would run it: the server
 * span continues the inbound traceparent, serve: false skips instrumentServe, queue extracts
 * detached _o11y Carriers as span links, scheduled gets a SERVER span, a throw is recorded and
 * rethrown, and mixed fetch + queue/scheduled Workers keep 15 s fetch batching while forcing
 * changed metrics on queue/scheduled flushes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { captureContext } from "@libo11y/core";
import { attachQueueCarrier } from "@libo11y/core/edge";
import { createRecorder } from "@libo11y/test";
import { metrics, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { WaitUntil } from "./flush.ts";
import { instrument } from "./instrument.ts";
import { setup } from "./setup.ts";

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

test("serve: false skips instrumentServe while keeping isolate setup and waitUntil flush", async () => {
  const rec = await createRecorder();
  try {
    const worker = instrument(
      {
        async fetch() {
          rec.telemetry.tracerProvider.getTracer("router").startSpan("custom.http").end();
          return new Response("custom");
        },
      },
      { telemetry: () => rec.telemetry, serve: false },
    );
    const ctx = context();
    const res = await worker.fetch?.(new Request("https://api.test/custom"), ENV, ctx);
    assert.equal(await res?.text(), "custom");
    await Promise.all(ctx.waited);
    assert.equal(ctx.waited.length, 1);

    // Only the handler's own span exists (no instrumentServe span or HTTP duration metric).
    assert.deepEqual(
      rec.spans().map((s) => s.name),
      ["custom.http"],
    );
    assert.ok(!(await rec.metricNames()).includes("http.server.request.duration"));
  } finally {
    await rec.shutdown();
  }
});

test("queue gets a consumer span with messaging attributes, extracted carrier links, and error recording", async () => {
  const rec = await createRecorder();
  try {
    const origin = rec.telemetry.tracerProvider.getTracer("origin").startActiveSpan("enqueue", (s) => {
      const c = captureContext(rec.telemetry);
      s.end();
      return c;
    });
    const worker = instrument(
      {
        async queue(batch: { queue: string; messages: readonly unknown[] }) {
          if (batch.messages.length > 2) throw new RangeError("too many");
        },
      },
      { telemetry: () => rec.telemetry },
    );
    const ctx = context();
    await worker.queue?.(
      {
        queue: "jobs",
        messages: [
          { id: "1", body: attachQueueCarrier({ job: "a" }, origin) },
          { id: "2", body: attachQueueCarrier({ job: "b" }, origin) },
        ],
      },
      ENV,
      ctx,
    );
    await assert.rejects(
      worker.queue?.({ queue: "jobs", messages: [1, 2, 3] }, ENV, ctx) as Promise<void>,
      RangeError,
    );
    await Promise.all(ctx.waited);
    assert.equal(ctx.waited.length, 2);
    const [, ok, failed] = rec.spans();
    assert.equal(ok?.name, "process jobs");
    assert.equal(ok?.kind, SpanKind.CONSUMER);
    assert.equal(ok?.attributes["messaging.destination.name"], "jobs");
    assert.equal(ok?.attributes["messaging.operation.type"], "process");
    assert.equal(ok?.attributes["messaging.batch.message_count"], 2);
    assert.equal(ok?.links.length, 1, "duplicate carriers deduplicated into one link");
    assert.equal(
      `00-${ok?.links[0]?.context.traceId}-${ok?.links[0]?.context.spanId}-01`,
      origin.traceparent,
    );
    assert.equal(ok?.status.code, SpanStatusCode.UNSET);
    assert.equal(failed?.status.code, SpanStatusCode.ERROR);
    assert.equal(failed?.attributes["error.type"], "RangeError");
    assert.equal(failed?.events[0]?.name, "exception");
  } finally {
    await rec.shutdown();
  }
});

test("scheduled gets a SERVER span with the cron and the scheduled time", async () => {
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
    assert.equal(span?.kind, SpanKind.SERVER);
    assert.equal(span?.attributes["faas.trigger"], "timer");
    assert.equal(span?.attributes["faas.cron"], "*/5 * * * *");
    assert.equal(span?.attributes["faas.time"], "2026-12-05T00:00:00.000Z");
  } finally {
    await rec.shutdown();
  }
});

test("mixed fetch + queue + scheduled Worker batches fetch metrics (15 s) while forcing queue/scheduled metrics", async () => {
  let metricPosts = 0;
  const worker = instrument(
    {
      async fetch() {
        return new Response("ok");
      },
      async queue() {
        metrics.getMeter("q").createCounter("queue.processed").add(1);
      },
      async scheduled() {
        metrics.getMeter("s").createCounter("cron.runs").add(1);
      },
    },
    {
      options: () => ({
        serviceName: "mixed-worker",
        environment: "test",
        console: false,
        exporter: {
          endpoint: "http://collector.test",
          fetch: async (req) => {
            if (req.url.endsWith("/v1/metrics")) metricPosts++;
            return new Response("{}", { status: 200 });
          },
        },
      }),
    },
  );

  try {
    // 1. First fetch exports initial HTTP duration metric.
    const c1 = context();
    await worker.fetch?.(new Request("https://api.test/a"), ENV, c1);
    await Promise.all(c1.waited);
    assert.equal(metricPosts, 1);

    // 2. Second fetch immediately after is throttled by the 15 s instrument() default!
    const c2 = context();
    await worker.fetch?.(new Request("https://api.test/b"), ENV, c2);
    await Promise.all(c2.waited);
    assert.equal(metricPosts, 1, "fetch metrics stay batched within 15 s");

    // 3. Queue handler runs within the 15 s window -> forceMetrics: true exports immediately!
    const c3 = context();
    await worker.queue?.({ queue: "jobs", messages: [] }, ENV, c3);
    await Promise.all(c3.waited);
    assert.equal(metricPosts, 2, "queue forces changed metrics within the event");

    // 4. Scheduled handler runs within the 15 s window -> forceMetrics: true exports immediately!
    const c4 = context();
    await worker.scheduled?.({ cron: "* * * * *", scheduledTime: Date.now() }, ENV, c4);
    await Promise.all(c4.waited);
    assert.equal(metricPosts, 3, "scheduled forces changed metrics within the event");
  } finally {
    const t = await setup();
    await t.shutdown();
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
