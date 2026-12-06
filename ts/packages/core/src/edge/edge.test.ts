/**
 * Boundary, wire-scope, and Workers/DO/alarm/scheduled/queue convention tests for @libo11y/core/edge.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ATTR_DURABLE_OBJECT_CLASS } from "@libo11y/spec";
import { SpanKind } from "@opentelemetry/api";
import { valueImports } from "../../../../scripts/import-graph.ts";
import { type Carrier, serializeCarrier, ZERO_CARRIER } from "../detached.ts";
import { VERSION } from "../version.ts";
import { SCOPE } from "./http-common.ts";
import {
  alarmSpanSpec,
  attachQueueCarrier,
  batchQueueMessages,
  DEFAULT_CARRIER_FIELD,
  DEFAULT_QUEUE_BATCH_MAX_BYTES,
  DEFAULT_QUEUE_MESSAGE_MAX_BYTES,
  durableObjectEnrichAttributes,
  durableObjectSpanSpec,
  extractQueueCarrier,
  queueBatchSpanSpec,
  scheduledSpanSpec,
} from "./workers-conventions.ts";

const CORE_SRC = join(import.meta.dirname, "..");
const ENTRY = join(CORE_SRC, "edge.ts");

/** Packages @libo11y/core/edge may import: zero Node builtins, zero browser-only globals. */
const ALLOWED_PACKAGES = new Set([
  "@libo11y/spec",
  "@opentelemetry/api",
  "@opentelemetry/core",
  "@opentelemetry/otlp-transformer",
  "@opentelemetry/sdk-metrics",
]);

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

test("@libo11y/core/edge reaches no Node builtin, no process global, and no dynamic import", () => {
  const { files, packages, dynamic } = valueImports(ENTRY);
  assert.deepEqual([...dynamic], [], "a run-time import the graph cannot follow");
  for (const p of packages) {
    assert.ok(!p.startsWith("node:"), `edge imports Node builtin ${p}`);
    assert.ok(ALLOWED_PACKAGES.has(p), `edge imports unexpected package ${p}`);
  }
  const forbidden: readonly [RegExp, string][] = [
    [/\bprocess\.|\btypeof\s+process\b|\bglobalThis\.process\b/, "process global"],
    [/\bBun\./, "Bun."],
    [/\bwindow\./, "window."],
    [/\bdocument\./, "document."],
    [/\brequire\s*\(/, "require("],
  ];
  const problems: string[] = [];
  for (const file of files) {
    const text = stripComments(readFileSync(file, "utf8"));
    for (const [pattern, what] of forbidden) {
      if (pattern.test(text)) problems.push(`${file}: ${what}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("@libo11y/core/edge preserves @libo11y/server wire scope and lockstep VERSION", () => {
  const pkg = JSON.parse(readFileSync(join(CORE_SRC, "..", "package.json"), "utf8")) as { version: string };
  assert.equal(SCOPE, "@libo11y/server");
  assert.equal(VERSION, pkg.version);
});

test("browser packages (@libo11y/web, @libo11y/webext, @libo11y/rum) never import @libo11y/core/edge", () => {
  const packagesDir = join(CORE_SRC, "..", "..");
  const hits: string[] = [];
  for (const pkg of ["web", "webext", "rum"]) {
    const srcDir = join(packagesDir, pkg, "src");
    const entries = readdirSync(srcDir, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      const file = join(entry.parentPath, entry.name);
      const text = stripComments(readFileSync(file, "utf8"));
      if (/["']@libo11y\/core\/edge["']/.test(text)) hits.push(file);
    }
  }
  assert.deepEqual(hits, []);
});

test("durableObjectSpanSpec and durableObjectEnrichAttributes follow semconv 1.41.0", () => {
  const server = durableObjectSpanSpec("ChannelObject", "sendMessage", SpanKind.SERVER);
  assert.equal(server.name, "ChannelObject/sendMessage");
  assert.equal(server.kind, SpanKind.SERVER);
  assert.deepEqual(server.attributes, {
    "rpc.system.name": "cloudflare_durable_object",
    "rpc.method": "ChannelObject/sendMessage",
    [ATTR_DURABLE_OBJECT_CLASS]: "ChannelObject",
  });
  assert.equal("rpc.service" in server.attributes, false);
  assert.equal("rpc.system" in server.attributes, false);

  const client = durableObjectSpanSpec("WorkspaceObject", "join", SpanKind.CLIENT);
  assert.equal(client.name, "WorkspaceObject/join");
  assert.equal(client.kind, SpanKind.CLIENT);
  assert.equal(client.attributes[ATTR_DURABLE_OBJECT_CLASS], "WorkspaceObject");

  assert.deepEqual(durableObjectEnrichAttributes("ChannelObject"), {
    [ATTR_DURABLE_OBJECT_CLASS]: "ChannelObject",
  });
});

test("alarmSpanSpec and scheduledSpanSpec produce SpanKind.SERVER timer roots", () => {
  const alarm = alarmSpanSpec("ChannelObject", "drainOutbox");
  assert.equal(alarm.name, "ChannelObject alarm drainOutbox");
  assert.equal(alarm.kind, SpanKind.SERVER);
  assert.deepEqual(alarm.attributes, {
    [ATTR_DURABLE_OBJECT_CLASS]: "ChannelObject",
    "faas.trigger": "timer",
  });

  const cronDefault = scheduledSpanSpec("*/5 * * * *");
  assert.equal(cronDefault.name, "scheduled */5 * * * *");
  assert.equal(cronDefault.kind, SpanKind.SERVER);
  assert.deepEqual(cronDefault.attributes, {
    "faas.trigger": "timer",
    "faas.cron": "*/5 * * * *",
  });

  const scheduledTime = Date.UTC(2026, 11, 6, 12, 30, 0);
  const cronNamed = scheduledSpanSpec("0 * * * *", { job: "prune-sessions", scheduledTime });
  assert.equal(cronNamed.name, "scheduled prune-sessions");
  assert.equal(cronNamed.kind, SpanKind.SERVER);
  assert.deepEqual(cronNamed.attributes, {
    "faas.trigger": "timer",
    "faas.cron": "0 * * * *",
    "faas.time": "2026-12-06T12:30:00.000Z",
  });

  // Invalid scheduledTime values omit faas.time cleanly without throwing.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1e20]) {
    const spec = scheduledSpanSpec("0 * * * *", { scheduledTime: bad });
    assert.equal("faas.time" in spec.attributes, false, String(bad));
  }
});

test("queueBatchSpanSpec produces SpanKind.CONSUMER with Cloudflare Queues attributes", () => {
  const withoutCount = queueBatchSpanSpec("projection");
  assert.equal(withoutCount.name, "process projection");
  assert.equal(withoutCount.kind, SpanKind.CONSUMER);
  assert.deepEqual(withoutCount.attributes, {
    "messaging.system": "cloudflare_queues",
    "messaging.operation.type": "process",
    "messaging.operation.name": "process",
    "messaging.destination.name": "projection",
    "faas.trigger": "pubsub",
  });

  const withCount = queueBatchSpanSpec("push", 12);
  assert.equal(withCount.attributes["messaging.batch.message_count"], 12);
});

test("attachQueueCarrier and extractQueueCarrier round-trip carriers and omit when over maxBytes", () => {
  assert.equal(DEFAULT_CARRIER_FIELD, "_o11y");
  assert.equal(DEFAULT_QUEUE_MESSAGE_MAX_BYTES, 120_000);
  assert.equal(DEFAULT_QUEUE_BATCH_MAX_BYTES, 200_000);

  const carrier: Carrier = {
    traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    tracestate: "vendor=abc",
    baggage: "tenant=acme",
  };
  const payload = { _tag: "MessageCreated", text: "hello" };

  // Zero / nullish carrier leaves payload untouched.
  assert.equal(attachQueueCarrier(payload, ZERO_CARRIER), payload);
  assert.equal(attachQueueCarrier(payload, undefined), payload);
  assert.equal(attachQueueCarrier(payload, null), payload);

  // Normal attachment does not mutate payload and round-trips via extractQueueCarrier.
  const attached = attachQueueCarrier(payload, carrier);
  assert.equal("_o11y" in payload, false);
  assert.equal(attached._o11y, serializeCarrier(carrier));
  assert.deepEqual(extractQueueCarrier(attached), carrier);

  // Custom field name works on both ends.
  const custom = attachQueueCarrier(payload, carrier, { field: "trace" });
  assert.equal(custom.trace, serializeCarrier(carrier));
  assert.deepEqual(extractQueueCarrier(custom, { field: "trace" }), carrier);
  assert.equal(extractQueueCarrier(custom), undefined);

  // Over maxBytes (counting UTF-8 bytes, not UTF-16 code units) omits carrier cleanly.
  const multibyte = { text: "🚀".repeat(20) }; // 80 UTF-8 bytes inside JSON
  const exactBareBytes = new TextEncoder().encode(JSON.stringify(multibyte)).byteLength;
  const omitted = attachQueueCarrier(multibyte, carrier, { maxBytes: exactBareBytes + 10 });
  assert.equal(omitted, multibyte);
  assert.equal("_o11y" in omitted, false);

  // Invalid / absent / non-object bodies return undefined.
  for (const bad of [null, undefined, "str", 42, {}, { _o11y: "" }, { _o11y: 123 }, { _o11y: "%zz" }]) {
    assert.equal(extractQueueCarrier(bad), undefined, String(bad));
  }
});

test("batchQueueMessages splits by both count and aggregate UTF-8 bytes", () => {
  assert.deepEqual(batchQueueMessages([]), []);

  // Count splitting.
  assert.deepEqual(batchQueueMessages([1, 2, 3, 4, 5], { maxMessages: 2, maxBytes: 1000 }), [
    [1, 2],
    [3, 4],
    [5],
  ]);

  // UTF-8 byte splitting (each "€" is 3 UTF-8 bytes, JSON string "\"€€\"" is 8 bytes).
  const items = ["€€", "€€", "€€", "€€"];
  assert.deepEqual(batchQueueMessages(items, { maxMessages: 100, maxBytes: 16 }), [
    ["€€", "€€"],
    ["€€", "€€"],
  ]);

  // Single item larger than maxBytes throws RangeError so no batch ever exceeds maxBytes.
  const huge = "x".repeat(50);
  assert.throws(
    () => batchQueueMessages(["a", huge, "b"], { maxMessages: 10, maxBytes: 20 }),
    (err: unknown) => err instanceof RangeError && /exceeds batch limit/.test(err.message),
  );

  // Non-finite or non-positive limits fall back cleanly to defaults.
  assert.deepEqual(
    batchQueueMessages(["a", "b"], {
      maxMessages: Number.NaN,
      maxBytes: Number.POSITIVE_INFINITY,
    }),
    [["a", "b"]],
  );
  assert.deepEqual(batchQueueMessages(["a", "b"], { maxMessages: 0, maxBytes: -10 }), [["a", "b"]]);

  // Custom encoder.
  assert.deepEqual(
    batchQueueMessages([{ s: "aaaa" }, { s: "bbbb" }, { s: "cccc" }], {
      maxBytes: 8,
      encode: (x) => x.s,
    }),
    [[{ s: "aaaa" }, { s: "bbbb" }], [{ s: "cccc" }]],
  );
});
