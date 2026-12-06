/**
 * The boundary of @libo11y/workers: the only Node builtin reachable from it is node:async_hooks,
 * which workerd provides under nodejs_compat or nodejs_als, and it reads no process global.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { valueImports } from "../../../scripts/import-graph.ts";

const SRC = import.meta.dirname;
const ENTRY = join(SRC, "index.ts");

/** The packages the package imports. @libo11y/server is never imported. */
const ALLOWED_PACKAGES = new Set([
  "node:async_hooks",
  "@libo11y/core",
  "@libo11y/core/edge",
  "@libo11y/core/internal",
  "@opentelemetry/api",
  "@opentelemetry/core",
  "@opentelemetry/otlp-transformer",
  "@opentelemetry/sdk-logs",
  "@opentelemetry/sdk-metrics",
  "@opentelemetry/sdk-trace",
]);

test("the package reaches node:async_hooks and no other Node builtin", () => {
  const { files, packages, dynamic } = valueImports(ENTRY);
  assert.deepEqual([...dynamic], [], "a run-time import the graph cannot follow");
  for (const p of packages) assert.ok(ALLOWED_PACKAGES.has(p), `the package imports ${p}`);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /\bprocess\.(env|stdout|stderr|versions)/, `${file} reads a process global`);
  }
});
