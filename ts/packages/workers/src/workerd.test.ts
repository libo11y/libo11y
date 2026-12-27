/**
 * The smoke test under a real workerd: it bundles test-support/worker.ts and
 * test-support/effect-worker.ts for the browser target with node:async_hooks external, as wrangler
 * would, and runs them under the workerd the package pins.
 *
 * Covers:
 * - Correlated traces, logs, and metrics via OTLP service binding (gzip protobuf, nodejs_compat)
 *   and global fetch (JSON, nodejs_als), with Durable Object traceDurableObjectStub/Method spans
 *   and queue traceQueueBatch linked CONSUMER spans.
 * - Authenticated RUM proxy (createRumProxy) stripping spoofed headers and adding trustedEdge
 *   secret + X-Forwarded-For over a service binding.
 * - Effect HttpRouter app via instrument({ serve: false }) with snapshot-diffing metrics proving
 *   read-only invocations skip redundant /v1/metrics POSTs, and with withTenant scopes that do not
 *   leak under nodejs_als alone.
 * - Bounded OTLP retry inside waitUntil against a flapping collector (503 -> 200).
 *
 * Bundling uses Bun.build, so Node skips it, as the Bun.serve example does.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type OtlpSink, startOtlpSink } from "@libo11y/test";

const WORKER = fileURLToPath(new URL("./test-support/worker.ts", import.meta.url));
const EFFECT_WORKER = fileURLToPath(new URL("./test-support/effect-worker.ts", import.meta.url));
const BAGGAGE_DUAL_WORKER = fileURLToPath(new URL("./test-support/baggage-dual-worker.ts", import.meta.url));
const BUNDLER = fileURLToPath(new URL("./test-support/bundle.ts", import.meta.url));
const WORKERD = fileURLToPath(new URL("../node_modules/.bin/workerd", import.meta.url));
const COMPATIBILITY_DATE = "2026-11-17";
/** Before nodejs_compat became the default, so nodejs_als provides AsyncLocalStorage and no process. */
const ALS_ONLY_DATE = "2026-07-01";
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

function config(sinkPort: number, rumPort: number, bindingPort: number, globalPort: number): string {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "binding", worker = .bindingWorker),
    (name = "global", worker = .globalWorker),
    (name = "sink", external = (address = "127.0.0.1:${sinkPort}", http = ())),
    (name = "rum", external = (address = "127.0.0.1:${rumPort}", http = ())),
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
    (name = "RUM_GATEWAY", service = "rum"),
    (name = "RUM_EDGE_SECRET", text = "workerd-edge-secret"),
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

function startMockRumGateway(): Promise<{
  readonly port: number;
  readonly received: {
    readonly path: string;
    readonly headers: IncomingMessage["headers"];
    readonly body: string;
  }[];
  close(): Promise<void>;
}> {
  const received: {
    readonly path: string;
    readonly headers: IncomingMessage["headers"];
    readonly body: string;
  }[] = [];
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json", "x-rum-gw": "ok" });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        received,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("a Worker under workerd exports correlated traces, logs, metrics, DO/queue spans, and proxies RUM", {
  skip: !underBun,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "libo11y-workerd-"));
  const code = bundle(WORKER, join(dir, "worker.js"));
  assert.doesNotMatch(code, /from\s*["']node:(?!async_hooks)/, "the bundle imports a Node builtin");
  const sink = await startOtlpSink();
  const rumGw = await startMockRumGateway();
  const sinkPort = Number(new URL(sink.url).port);
  const [bindingPort, globalPort] = [await freePort(), await freePort()];
  writeFileSync(join(dir, "config.capnp"), config(sinkPort, rumGw.port, bindingPort, globalPort));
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

    // Concurrent requests on one isolate, one continuing an inbound trace, plus DO, queue, and RUM proxy.
    const responses = await Promise.all([
      fetch(`${binding}/work/traced`, { headers: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` } }),
      ...[1, 2, 3, 4].map((i) => fetch(`${binding}/work/${i}`)),
      fetch(`${binding}/do/alpha`),
      fetch(`${binding}/queue`),
      fetch(`${global}/work/json`),
      fetch(`${binding}/_o11y/v1/logs?sent_at=99`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "session=secret",
          authorization: "Bearer leak",
          "cf-connecting-ip": "203.0.113.9",
          "cf-ipcountry": "RU",
          "x-o11y-edge-secret": "spoofed",
        },
        body: '{"resourceLogs":[]}',
      }),
    ]);
    for (const res of responses) assert.equal(res.status, 200, `${await res.clone().text()}\n${output}`);
    const traced = (await (responses[0] as Response).json()) as { traceId: string; now: number };
    assert.equal(traced.traceId, TRACE_ID, "the handler's span joined the inbound trace");
    assert.ok(Math.abs(traced.now - started) < 60_000, "Date.now is wall-clock time");

    // Verify RUM proxy stripped spoofed headers and injected trustedEdge secret + X-Forwarded-For.
    assert.equal(rumGw.received.length, 1);
    const rumReq = rumGw.received[0];
    assert.equal(rumReq?.path, "/_o11y/v1/logs?sent_at=99");
    assert.equal(rumReq?.headers["x-o11y-edge-secret"], "workerd-edge-secret");
    assert.equal(rumReq?.headers["x-forwarded-for"], "203.0.113.9");
    assert.equal(rumReq?.headers["cf-ipcountry"], undefined, "spoofed cf-ipcountry stripped");
    assert.equal(rumReq?.headers.cookie, undefined);
    assert.equal(rumReq?.headers.authorization, undefined);
    assert.equal(rumReq?.body, '{"resourceLogs":[]}');

    const spans = (): Json[] => flat(sink.traces(), "resourceSpans", "scopeSpans", "spans");
    const logs = (): Json[] => flat(sink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const metricsNamed = (name: string): Json[] =>
      flat(sink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter((m) => m.name === name);
    await waitFor(() => spans().filter((s) => s.name === "work").length >= 6, "six work spans", sink);
    await waitFor(() => spans().some((s) => s.name === "Counter/increment"), "DO method span", sink);
    await waitFor(() => spans().some((s) => s.name === "process projection"), "queue consumer span", sink);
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
      () => spans().filter((s) => s.name === "Counter/increment").length >= 4,
      "the later DO spans",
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

    // Durable Object: Worker CLIENT span (Counter/fetch) -> DO server span (GET /counter) -> DO method (Counter/increment).
    const counterSpan = spans().find((s) => s.name === "GET /counter");
    const client = spans().find((s) => s.spanId === counterSpan?.parentSpanId);
    assert.equal(client?.name, "Counter/fetch");
    assert.equal(attrs(client as Json)["rpc.system.name"], "cloudflare_durable_object");
    assert.equal(attrs(client as Json)["o11y.durable_object.class"], "Counter");
    const doMethod = spans().find((s) => s.name === "Counter/increment");
    assert.equal(attrs(doMethod as Json)["rpc.method"], "Counter/increment");
    assert.equal(attrs(doMethod as Json)["o11y.durable_object.class"], "Counter");
    const counted = logs().find((l) => (l.body as Json)?.stringValue === "counted");
    assert.equal(counted?.spanId, doMethod?.spanId);

    // Queue consumer span links back to the originating enqueue span via _o11y Carrier.
    const enqueueSpan = spans().find((s) => s.name === "enqueue");
    const queueSpan = spans().find((s) => s.name === "process projection");
    assert.ok(enqueueSpan && queueSpan);
    const links = (queueSpan.links ?? []) as { traceId: string; spanId: string }[];
    assert.equal(links.length, 1);
    assert.equal(links[0]?.traceId, enqueueSpan.traceId);
    assert.equal(links[0]?.spanId, enqueueSpan.spanId);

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
    assert.doesNotMatch(output, /dropped queued cross-context actions/, "a flush crossed invocations");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r).once("error", r));
    await rumGw.close();
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Effect HttpRouter with instrument({ serve: false }) skips redundant metrics on read-only requests and retries 503", {
  skip: !underBun,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "libo11y-workerd-effect-"));
  const code = bundle(EFFECT_WORKER, join(dir, "effect.js"));
  assert.doesNotMatch(code, /from\s*["']node:(?!async_hooks)/, "the bundle imports a Node builtin");
  const sink = await startOtlpSink();

  // Put a tiny flapping proxy in front of sink that returns 503 on the very first /v1/traces POST
  // to prove bounded retry inside workerd's waitUntil delivers the span on retry!
  let trace503s = 0;
  const proxyServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      if (req.url === "/v1/traces" && trace503s === 0) {
        trace503s++;
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("try again");
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && k.toLowerCase() !== "host") headers[k] = v;
      }
      const forwarded = await fetch(`${sink.url}${req.url ?? ""}`, {
        method: req.method ?? "POST",
        headers,
        body: Buffer.concat(chunks),
      });
      res.writeHead(forwarded.status, {
        "content-type": forwarded.headers.get("content-type") ?? "application/json",
      });
      res.end(Buffer.from(await forwarded.arrayBuffer()));
    });
  });
  const proxyPort = await new Promise<number>((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(0, "127.0.0.1", () => {
      const addr = proxyServer.address();
      resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
    });
  });

  const port = await freePort();
  const alsPort = await freePort();
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "effect", worker = .effectWorker),
    (name = "effectAls", worker = .effectAlsWorker),
    (name = "loopback", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [
    (name = "effect", address = "127.0.0.1:${port}", http = (), service = "effect"),
    (name = "effectAls", address = "127.0.0.1:${alsPort}", http = (), service = "effectAls"),
  ],
);

const effectAlsWorker :Workerd.Worker = (
  modules = [(name = "effect.js", esModule = embed "effect.js")],
  compatibilityDate = "${ALS_ONLY_DATE}",
  compatibilityFlags = ["nodejs_als"],
  globalOutbound = "loopback",
  bindings = [(name = "OTEL_EXPORTER_OTLP_ENDPOINT", text = "${sink.url}")],
);

const effectWorker :Workerd.Worker = (
  modules = [(name = "effect.js", esModule = embed "effect.js")],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  globalOutbound = "loopback",
  bindings = [(name = "OTEL_EXPORTER_OTLP_ENDPOINT", text = "http://127.0.0.1:${proxyPort}")],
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
    assert.equal(trace503s, 1, "first /v1/traces POST got 503 and was retried successfully");

    // Snapshot-diffing metrics check: two sequential read-only requests emit spans but 0 new /v1/metrics POSTs!
    const metricPostsBefore = sink.requests().filter((r) => r.path === "/v1/metrics").length;
    assert.equal((await fetch(`${base}/readonly`)).status, 200);
    assert.equal((await fetch(`${base}/readonly`)).status, 200);
    await waitFor(
      () => spans().filter((s) => s.name === "items.readonly").length >= 2,
      "two readonly spans",
      sink,
    );
    const metricPostsAfter = sink.requests().filter((r) => r.path === "/v1/metrics").length;
    assert.equal(
      metricPostsAfter,
      metricPostsBefore,
      "read-only requests must not emit redundant /v1/metrics POSTs",
    );

    // Tenants stay in their scopes, with and without the process global Effect restores contexts with.
    for (const at of [port, alsPort]) {
      const tenants = ["org_1", "org_2", "org_3"];
      const seen = await Promise.all(
        tenants.map(async (id) => (await fetch(`http://127.0.0.1:${at}/tenant/${id}`)).text()),
      );
      assert.deepEqual(
        seen,
        tenants.map((id) => `${id} none none none`),
        output,
      );
    }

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
    await new Promise<void>((done) => proxyServer.close(() => done()));
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workerd: baggage attributes, public edge stripping, DO fetch+RPC, service binding fetch+RPC W3C context, queue hop, and cumulative+delta dual export", {
  skip: !underBun,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "libo11y-workerd-dual-"));
  const code = bundle(BAGGAGE_DUAL_WORKER, join(dir, "worker.js"));
  assert.doesNotMatch(code, /from\s*["']node:(?!async_hooks)/, "the bundle imports a Node builtin");
  const legacySink = await startOtlpSink();
  const gatewaySink = await startOtlpSink();
  const legacyPort = Number(new URL(legacySink.url).port);
  const gatewayPort = Number(new URL(gatewaySink.url).port);
  const port = await freePort();

  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "app", worker = .appWorker),
    (name = "internal-svc", worker = .internalWorker),
    (name = "legacy", external = (address = "127.0.0.1:${legacyPort}", http = ())),
    (name = "gateway", external = (address = "127.0.0.1:${gatewayPort}", http = ())),
  ],
  sockets = [(name = "app", address = "127.0.0.1:${port}", http = (), service = "app")],
);

const appWorker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [
    (name = "LEGACY_OTLP", service = "legacy"),
    (name = "GATEWAY_OTLP", service = "gateway"),
    (name = "ROOM", durableObjectNamespace = "Room"),
    (name = "INTERNAL_SVC", service = (name = "internal-svc", entrypoint = "InternalWorker")),
  ],
  durableObjectNamespaces = [(className = "Room", uniqueKey = "libo11y-dual-room")],
  durableObjectStorage = (inMemory = void),
);

const internalWorker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [
    (name = "LEGACY_OTLP", service = "legacy"),
    (name = "GATEWAY_OTLP", service = "gateway"),
  ],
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
    await waitUntilServing(`${base}/edge-check`, child, () => output);

    // 1. Public edge strips spoofed app.tenant baggage while keeping other entries.
    const edgeRes = await fetch(`${base}/edge-check`, {
      headers: { baggage: "app.tenant=org_spoof, keep=ok" },
    });
    assert.equal(edgeRes.status, 200);
    const edgeJson = (await edgeRes.json()) as { seenBaggage: string | null; seenTenant: string | null };
    assert.equal(edgeJson.seenBaggage, "keep=ok");
    assert.equal(edgeJson.seenTenant, null);

    // 2. Tenant work propagates across DO fetch, DO RPC, service binding fetch+RPC,
    // and queue hop, and dual-exports cumulative + delta.
    const r1 = await fetch(`${base}/org/org_real`, {
      headers: { baggage: "app.tenant=org_spoof" },
    });
    assert.equal(r1.status, 200, `${await r1.clone().text()}\n${output}`);
    const j1 = (await r1.json()) as {
      tenant: string;
      doTenant: string;
      doRpcTenant: string | null;
      svcFetchTenant: string | null;
      svcRpcTenant: string | null;
      queueTenant: string | null;
    };
    assert.equal(j1.tenant, "org_real");
    assert.equal(j1.doTenant, "org_real");
    assert.equal(j1.doRpcTenant, "org_real", "tenant must survive DO RPC hop in workerd");
    assert.equal(j1.svcFetchTenant, "org_real", "tenant must survive service binding fetch hop in workerd");
    assert.equal(j1.svcRpcTenant, "org_real", "tenant must survive service binding RPC hop in workerd");
    assert.equal(j1.queueTenant, "org_real", "tenant must survive queue hop in workerd");

    const r2 = await fetch(`${base}/org/org_real`);
    assert.equal(r2.status, 200);

    const legacySpans = () => flat(legacySink.traces(), "resourceSpans", "scopeSpans", "spans");
    const gatewaySpans = () => flat(gatewaySink.traces(), "resourceSpans", "scopeSpans", "spans");
    const legacyLogs = () => flat(legacySink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const gatewayLogs = () => flat(gatewaySink.logs(), "resourceLogs", "scopeLogs", "logRecords");
    const legacyHits = () =>
      flat(legacySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
        (m) => m.name === "org.hits",
      );
    const gatewayHits = () =>
      flat(gatewaySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
        (m) => m.name === "org.hits",
      );
    const gatewayActive = () =>
      flat(gatewaySink.metrics(), "resourceMetrics", "scopeMetrics", "metrics").filter(
        (m) => m.name === "org.active",
      );

    await waitFor(
      () => legacySpans().filter((s) => s.name === "Room/sync").length >= 2,
      "legacy DO fetch spans",
      legacySink,
    );
    await waitFor(
      () => gatewaySpans().filter((s) => s.name === "Room/postNote" && s.kind === 2).length >= 2,
      "gateway DO RPC server spans",
      gatewaySink,
    );
    await waitFor(
      () => gatewaySpans().filter((s) => s.name === "InternalSvc/audit" && s.kind === 2).length >= 2,
      "gateway service binding RPC server spans",
      gatewaySink,
    );
    await waitFor(
      () => gatewaySpans().filter((s) => s.name === "queue.note").length >= 2,
      "gateway queue consumer spans",
      gatewaySink,
    );
    await waitFor(
      () => legacyLogs().some((l) => (l.body as Json)?.stringValue === "room note posted"),
      "legacy DO RPC logs",
      legacySink,
    );
    await waitFor(
      () => gatewayLogs().some((l) => (l.body as Json)?.stringValue === "internal svc audit"),
      "gateway service binding RPC logs",
      gatewaySink,
    );
    await waitFor(
      () => gatewayLogs().some((l) => (l.body as Json)?.stringValue === "queue note handled"),
      "gateway queue logs",
      gatewaySink,
    );
    await waitFor(() => legacyHits().length >= 2, "legacy cumulative metrics", legacySink);
    await waitFor(() => gatewayHits().length >= 2, "gateway delta metrics", gatewaySink);
    await waitFor(() => gatewayActive().length >= 2, "gateway UpDownCounter metrics", gatewaySink);

    // Verify tenant attribute stamped on both sinks across all hops (and absent on edge-check).
    for (const spans of [legacySpans(), gatewaySpans()]) {
      for (const name of ["org.work", "Room/sync", "Room/postNote", "InternalSvc/audit", "queue.note"]) {
        const match = spans.find((s) => s.name === name && (name.includes("/") ? s.kind === 2 : true));
        assert.ok(match, `missing span ${name}`);
        assert.equal(attrs(match)["app.tenant"], "org_real", `${name} must carry org_real`);
      }
      const edgeSpan = spans.find((s) => s.name === "GET /edge-check");
      assert.equal(attrs(edgeSpan as Json)["app.tenant"], undefined);
    }

    // Legacy sink: cumulative (2) WITH service.instance.id.
    const legacyMetricRes = resourcesOf(legacySink.metrics(), "resourceMetrics");
    assert.match(String(legacyMetricRes[0]?.["service.instance.id"]), /^[0-9a-f-]{36}$/);
    const legacySum = legacyHits()[0]?.sum as Json | undefined;
    assert.equal(legacySum?.aggregationTemporality, 2);

    // Gateway sink: delta (1) for the Counter, still WITH service.instance.id, carrying app.tenant.
    const gatewayMetricRes = resourcesOf(gatewaySink.metrics(), "resourceMetrics");
    assert.ok(gatewayMetricRes.length > 0);
    for (const r of gatewayMetricRes) {
      assert.match(
        String(r["service.instance.id"]),
        /^[0-9a-f-]{36}$/,
        "gateway delta metrics keep service.instance.id",
      );
    }
    const gatewaySum = gatewayHits()[0]?.sum as Json | undefined;
    assert.equal(gatewaySum?.aggregationTemporality, 1);
    const firstGatewayDp = (gatewaySum?.dataPoints as Json[] | undefined)?.[0] as Json;
    assert.equal(attrs(firstGatewayDp)["app.tenant"], "org_real");
    const gatewayUdcSum = gatewayActive()[0]?.sum as Json | undefined;
    assert.equal(
      gatewayUdcSum?.aggregationTemporality,
      2,
      "an UpDownCounter stays CUMULATIVE (2) under the delta preference",
    );

    assert.doesNotMatch(output, /Uncaught|Disallowed operation|dropped queued cross-context actions/);
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r).once("error", r));
    await legacySink.close();
    await gatewaySink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
