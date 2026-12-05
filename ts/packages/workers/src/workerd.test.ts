/**
 * The smoke test under a real workerd: it bundles test-support/worker.ts for the browser target
 * with node:async_hooks external (test-support/bundle.ts), as wrangler would, and runs two copies of it under the workerd
 * the package pins. One exports through an OTLP service binding to the in-process sink of
 * @libo11y/test, gzip-compressed, under nodejs_compat, and holds the Counter Durable Object. The
 * other exports through the global fetch to OTEL_EXPORTER_OTLP_ENDPOINT as OTLP/JSON, under
 * nodejs_als alone. The test checks that every signal arrives, that the server span continues the
 * inbound traceparent, that logs carry their span's IDs, that the Durable Object's span is a child
 * of the Worker's client span, and that timestamps are wall-clock times.
 *
 * Bundling uses Bun.build, so Node skips it, as the Bun.serve example does.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type OtlpSink, startOtlpSink } from "@libo11y/test";

const WORKER = fileURLToPath(new URL("./test-support/worker.ts", import.meta.url));
const EFFECT_WORKER = fileURLToPath(new URL("./test-support/effect-worker.ts", import.meta.url));
const BUNDLER = fileURLToPath(new URL("./test-support/bundle.ts", import.meta.url));
const WORKERD = fileURLToPath(new URL("../node_modules/.bin/workerd", import.meta.url));
const COMPATIBILITY_DATE = "2026-11-17";
const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const PARENT_ID = "b7ad6b7169203331";

type Json = Record<string, unknown>;

const underBun = process.versions.bun !== undefined;

/** Bundles a worker with test-support/bundle.ts, in a child: Bun.build cannot run inside bun test. */
function bundle(entry: string, outfile: string): string {
  const result = spawnSync(process.execPath, [BUNDLER, entry, outfile], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `the worker did not bundle:\n${result.stdout}${result.stderr}`);
  return readFileSync(outfile, "utf8");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function flat(requests: readonly unknown[], resource: string, scope: string, items: string): Json[] {
  return (requests as Json[]).flatMap((req) =>
    ((req[resource] ?? []) as Json[]).flatMap((r) =>
      ((r[scope] ?? []) as Json[]).flatMap((s) => (s[items] ?? []) as Json[]),
    ),
  );
}

function attrs(item: Json): Record<string, unknown> {
  const list = (item.attributes ?? []) as { key: string; value: Json }[];
  return Object.fromEntries(list.map((a) => [a.key, Object.values(a.value)[0]]));
}

function resourcesOf(requests: readonly unknown[], resource: string): Record<string, unknown>[] {
  return (requests as Json[]).flatMap((req) =>
    ((req[resource] ?? []) as Json[]).map((r) => attrs((r.resource ?? {}) as Json)),
  );
}

function config(sinkPort: number, bindingPort: number, globalPort: number): string {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "binding", worker = .bindingWorker),
    (name = "global", worker = .globalWorker),
    (name = "sink", external = (address = "127.0.0.1:${sinkPort}", http = ())),
    (name = "loopback", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [
    (name = "binding", address = "127.0.0.1:${bindingPort}", http = (), service = "binding"),
    (name = "global", address = "127.0.0.1:${globalPort}", http = (), service = "global"),
  ],
);

const bindingWorker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [
    (name = "SERVICE_NAME", text = "workerd-binding"),
    (name = "OTEL_EXPORTER_OTLP_ENDPOINT", text = "http://otlp.internal"),
    (name = "OTLP", service = "sink"),
    (name = "COUNTER", durableObjectNamespace = "Counter"),
  ],
  durableObjectNamespaces = [(className = "Counter", uniqueKey = "libo11y-smoke-counter")],
  durableObjectStorage = (inMemory = void),
);

const globalWorker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  compatibilityFlags = ["nodejs_als"],
  globalOutbound = "loopback",
  bindings = [
    (name = "SERVICE_NAME", text = "workerd-global"),
    (name = "OTEL_EXPORTER_OTLP_ENDPOINT", text = "http://127.0.0.1:${sinkPort}"),
    (name = "OTEL_EXPORTER_OTLP_PROTOCOL", text = "http/json"),
    (name = "OTEL_RESOURCE_ATTRIBUTES", text = "service.namespace=smoke"),
  ],
);
`;
}

async function waitUntilServing(url: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`workerd exited ${child.exitCode}:\n${output()}`);
    try {
      await fetch(url, { signal: AbortSignal.timeout(500) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`workerd did not start:\n${output()}`);
}

async function waitFor(check: () => boolean, what: string, sink: OtlpSink): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`${what} never arrived; the sink saw ${JSON.stringify(sink.requests())}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a Worker under workerd exports correlated traces, logs and metrics", { skip: !underBun }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "libo11y-workerd-"));
  const code = bundle(WORKER, join(dir, "worker.js"));
  assert.doesNotMatch(code, /from\s*["']node:(?!async_hooks)/, "the bundle imports a Node builtin");
  const sink = await startOtlpSink();
  const sinkPort = Number(new URL(sink.url).port);
  const [bindingPort, globalPort] = [await freePort(), await freePort()];
  writeFileSync(join(dir, "config.capnp"), config(sinkPort, bindingPort, globalPort));
  let output = "";
  const child = spawn(WORKERD, ["serve", join(dir, "config.capnp"), "--verbose"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => {
    output += d.toString();
  });
  child.stderr?.on("data", (d: Buffer) => {
    output += d.toString();
  });
  try {
    const binding = `http://127.0.0.1:${bindingPort}`;
    const global = `http://127.0.0.1:${globalPort}`;
    await waitUntilServing(`${binding}/work/ready`, child, () => output);
    await waitUntilServing(`${global}/work/ready`, child, () => output);
    const started = Date.now();

    // Concurrent requests on one isolate, one continuing an inbound trace.
    const responses = await Promise.all([
      fetch(`${binding}/work/traced`, { headers: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` } }),
      ...[1, 2, 3, 4].map((i) => fetch(`${binding}/work/${i}`)),
      fetch(`${binding}/do/alpha`),
      fetch(`${global}/work/json`),
    ]);
    for (const res of responses) assert.equal(res.status, 200, `${await res.clone().text()}\n${output}`);
    const traced = (await (responses[0] as Response).json()) as { traceId: string; now: number };
    assert.equal(traced.traceId, TRACE_ID, "the handler's span joined the inbound trace");
    assert.ok(Math.abs(traced.now - started) < 60_000, "Date.now is wall-clock time");

    const spans = (): Json[] => flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const logs = (): Json[] => flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const metricsNamed = (name: string): Json[] =>
      flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter((m) => m.name === name);
    await waitFor(() => spans().filter((s) => s.name === "work").length >= 6, "six work spans", sink);
    await waitFor(() => spans().some((s) => s.name === "GET /counter"), "the Durable Object span", sink);
    await waitFor(
      () => logs().filter((l) => (l.body as Json)?.stringValue === "working").length >= 6,
      "the logs",
      sink,
    );
    await waitFor(() => metricsNamed("smoke.work").length > 0, "the counter", sink);

    // Later invocations, in the Worker and the Durable Object, still export: no flush got stuck.
    for (const i of [1, 2, 3]) {
      assert.equal((await fetch(`${binding}/work/later${i}`)).status, 200);
      assert.equal((await fetch(`${binding}/do/alpha`)).status, 200);
    }
    await waitFor(() => logs().some((l) => attrs(l)["work.id"] === "later3"), "the later logs", sink);
    await waitFor(() => spans().filter((s) => s.name === "work").length >= 9, "the later work spans", sink);
    await waitFor(
      () => spans().filter((s) => s.name === "GET /counter").length >= 4,
      "the later spans",
      sink,
    );
    await waitFor(
      () => logs().filter((l) => (l.body as Json)?.stringValue === "counted").length >= 4,
      "the later counts",
      sink,
    );

    // The server span continues the inbound traceparent, and the work span is its child.
    const server = spans().find((s) => s.name === "GET /work/:id" && s.traceId === TRACE_ID);
    assert.ok(server, "the server span arrived");
    assert.equal(server.parentSpanId, PARENT_ID);
    assert.equal(attrs(server)["http.route"], "/work/:id");
    const work = spans().find((s) => s.name === "work" && s.traceId === TRACE_ID);
    assert.equal(work?.parentSpanId, server.spanId);

    // Every log carries the IDs of the span it was written in.
    const tracedLog = logs().find((l) => attrs(l)["work.id"] === "traced");
    assert.equal(tracedLog?.traceId, TRACE_ID);
    assert.equal(tracedLog?.spanId, work?.spanId);
    for (const log of logs().filter((l) => (l.body as Json)?.stringValue === "working")) {
      const span = spans().find((s) => s.spanId === log.spanId);
      assert.ok(span, `log ${JSON.stringify(log)} has no span`);
      assert.equal(span.traceId, log.traceId);
    }

    // The Durable Object's server span is a child of the Worker's client span.
    const counterSpan = spans().find((s) => s.name === "GET /counter");
    const client = spans().find((s) => s.spanId === counterSpan?.parentSpanId);
    assert.equal(client?.name, "GET");
    const counted = logs().find((l) => (l.body as Json)?.stringValue === "counted");
    assert.equal(counted?.spanId, counterSpan?.spanId);

    // The counter is cumulative, and timestamps are wall-clock times.
    const counter = metricsNamed("smoke.work")[0] as Json;
    assert.equal((counter.sum as Json).aggregationTemporality, 2);
    const startNanos = BigInt(String(server.startTimeUnixNano));
    assert.ok(
      startNanos > BigInt(started - 60_000) * 1_000_000n &&
        startNanos < BigInt(Date.now() + 60_000) * 1_000_000n,
      `span start ${startNanos} is not near now`,
    );

    // Both isolates describe themselves; each exported the way its config says.
    const resources = resourcesOf(sink.traces(), "resourceSpans");
    const bindingResource = resources.find((r) => r["service.name"] === "workerd-binding");
    const globalResource = resources.find((r) => r["service.name"] === "workerd-global");
    assert.equal(bindingResource?.["process.runtime.name"], "workerd");
    assert.equal(bindingResource?.["cloud.provider"], "cloudflare");
    assert.match(String(bindingResource?.["service.instance.id"]), /^[0-9a-f-]{36}$/);
    assert.equal(globalResource?.["service.namespace"], "smoke");
    const requests = sink.requests();
    assert.ok(requests.some((r) => r.encoding === "gzip" && r.contentType === "application/x-protobuf"));
    assert.ok(requests.some((r) => r.encoding === undefined && r.contentType === "application/json"));
    assert.doesNotMatch(output, /Uncaught|Disallowed operation/, "workerd reported an error");
    // A flush that waited on another invocation's promise would leave work queued in a dead context.
    assert.doesNotMatch(output, /dropped queued cross-context actions/, "a flush crossed invocations");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r).once("error", r));
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an Effect HttpRouter app under workerd continues the inbound trace through @libo11y/effect", {
  skip: !underBun,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "libo11y-workerd-effect-"));
  const code = bundle(EFFECT_WORKER, join(dir, "effect.js"));
  assert.doesNotMatch(code, /from\s*["']node:(?!async_hooks)/, "the bundle imports a Node builtin");
  const sink = await startOtlpSink();
  const port = await freePort();
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "effect", worker = .effectWorker),
    (name = "loopback", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [(name = "effect", address = "127.0.0.1:${port}", http = (), service = "effect")],
);

const effectWorker :Workerd.Worker = (
  modules = [(name = "effect.js", esModule = embed "effect.js")],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  globalOutbound = "loopback",
  bindings = [(name = "OTEL_EXPORTER_OTLP_ENDPOINT", text = "${sink.url}")],
);
`,
  );
  let output = "";
  const child = spawn(WORKERD, ["serve", join(dir, "config.capnp"), "--verbose"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => {
    output += d.toString();
  });
  child.stderr?.on("data", (d: Buffer) => {
    output += d.toString();
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    await waitUntilServing(`${base}/items/ready`, child, () => output);
    const responses = await Promise.all([
      fetch(`${base}/items/7`, { headers: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` } }),
      fetch(`${base}/items/8`),
      fetch(`${base}/items/9`),
    ]);
    for (const res of responses) assert.equal(res.status, 200, `${await res.clone().text()}\n${output}`);

    const spans = (): Json[] => flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const logs = (): Json[] => flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    await waitFor(
      () => spans().some((s) => s.name === "items.lookup" && s.traceId === TRACE_ID),
      "the route span",
      sink,
    );
    await waitFor(() => logs().some((l) => l.traceId === TRACE_ID), "the route log", sink);
    await waitFor(
      () =>
        flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").some(
          (m) => m.name === "effect.lookups",
        ),
      "the Effect counter",
      sink,
    );

    // Effect's HttpServer span (SPAN_KIND_SERVER is 2) continues the inbound traceparent.
    const server = spans().find((s) => s.traceId === TRACE_ID && s.kind === 2);
    assert.ok(server, `no server span in ${JSON.stringify(spans().map((s) => [s.name, s.kind]))}`);
    assert.equal(server.parentSpanId, PARENT_ID);
    const lookup = spans().find((s) => s.name === "items.lookup" && s.traceId === TRACE_ID);
    assert.equal(lookup?.parentSpanId, server.spanId);
    const log = logs().find((l) => l.traceId === TRACE_ID);
    assert.equal((log?.body as Json | undefined)?.stringValue, "looking up");
    assert.equal(log?.spanId, lookup?.spanId);
    assert.doesNotMatch(output, /Uncaught|Disallowed operation|dropped queued cross-context actions/);
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r).once("error", r));
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
