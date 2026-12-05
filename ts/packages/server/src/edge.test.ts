/**
 * The boundary of @libo11y/server/edge: nothing reachable from it imports a Node builtin or a
 * package that does, so @libo11y/workers can bundle it for workerd.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { valueImports } from "../../../scripts/import-graph.ts";

const SRC = import.meta.dirname;
const ENTRY = join(SRC, "edge.ts");

/** The packages edge modules may import. None of them reaches a Node builtin. */
const ALLOWED_PACKAGES = new Set([
  "@libo11y/core",
  "@libo11y/spec",
  "@opentelemetry/api",
  "@opentelemetry/core",
  "@opentelemetry/otlp-transformer",
  "@opentelemetry/sdk-metrics",
]);

test("the edge entry reaches no Node builtin and no Node-only module", () => {
  const { files, packages, dynamic } = valueImports(ENTRY);
  assert.deepEqual([...dynamic], [], "a run-time import the graph cannot follow");
  for (const p of packages) assert.ok(ALLOWED_PACKAGES.has(p), `edge imports ${p}`);
  const rel = [...files].map((f) => f.slice(SRC.length + 1)).sort();
  assert.deepEqual(rel, [
    "edge.ts",
    "fetch.ts",
    "glob.ts",
    "http-common.ts",
    "otlp-proto-metrics.ts",
    "serve.ts",
    "version.ts",
  ]);
});

test("the edge entry exports what @libo11y/workers takes from it", async () => {
  const m = await import("./edge.ts");
  assert.equal(typeof m.instrumentServe, "function");
  assert.equal(typeof m.instrumentFetch, "function");
  assert.equal(typeof m.setRoute, "function");
  assert.equal(typeof m.OtlpProtobufMetricsSerializer.serializeRequest, "function");
});
