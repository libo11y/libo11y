/**
 * The boundary of @libo11y/server/edge: it re-exports strictly from @libo11y/core/edge without
 * pulling any Node builtin or Node-only module from @libo11y/server.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { valueImports } from "../../../scripts/import-graph.ts";

const SRC = import.meta.dirname;
const ENTRY = join(SRC, "edge.ts");

/** The packages @libo11y/server/edge may import. None of them reaches a Node builtin. */
const ALLOWED_PACKAGES = new Set(["@libo11y/core/edge"]);

test("the edge entry reaches no Node builtin and no Node-only module", () => {
  const { files, packages, dynamic } = valueImports(ENTRY);
  assert.deepEqual([...dynamic], [], "a run-time import the graph cannot follow");
  for (const p of packages) assert.ok(ALLOWED_PACKAGES.has(p), `edge imports ${p}`);
  const rel = [...files].map((f) => f.slice(SRC.length + 1)).sort();
  assert.deepEqual(rel, ["edge.ts"]);
});

test("the edge entry exports what @libo11y/workers and 0.7/0.8 consumers take from it", async () => {
  const m = await import("./edge.ts");
  assert.equal(typeof m.instrumentServe, "function");
  assert.equal(typeof m.instrumentFetch, "function");
  assert.equal(typeof m.setRoute, "function");
  assert.equal(typeof m.OtlpProtobufMetricsSerializer.serializeRequest, "function");
});
