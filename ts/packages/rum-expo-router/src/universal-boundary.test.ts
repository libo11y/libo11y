/**
 * Module boundary checks for `@libo11y/rum-expo-router/universal`:
 * - universal-web.ts never statically imports `@libo11y/rum`, `@libo11y/rum-react-native`,
 *   `@libo11y/react-native`, or `react-native`, and loads `@libo11y/rum` via dynamic import() so
 *   it splits out of the initial web bundle.
 * - universal-native.ts never imports `@libo11y/rum` or `@libo11y/web` at runtime, and wires
 *   `@libo11y/rum-react-native` and `@libo11y/rum-react-native/expo`.
 * - package.json orders "browser" before "react-native" and "default" under exports["./universal"].
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { valueImports } from "../../../scripts/import-graph.ts";

const SRC = import.meta.dirname;

test("universal-web.ts keeps @libo11y/rum dynamic and pulls in zero React Native modules", () => {
  const graph = valueImports(join(SRC, "universal-web.ts"));
  assert.equal(
    graph.packages.has("@libo11y/rum"),
    false,
    "universal-web.ts must not statically import @libo11y/rum",
  );
  assert.equal(graph.packages.has("@libo11y/rum-react-native"), false);
  assert.equal(graph.packages.has("@libo11y/rum-react-native/expo"), false);
  assert.equal(graph.packages.has("@libo11y/react-native"), false);
  assert.equal(graph.packages.has("react-native"), false);
  assert.equal(graph.packages.has("@libo11y/rum-react"), true);
  assert.equal(graph.packages.has("expo-router"), true);
  assert.equal(graph.packages.has("react"), true);
  assert.deepEqual([...graph.dynamic], [join(SRC, "universal-web.ts")]);
});

test("universal-native.ts pulls in @libo11y/rum-react-native/expo and zero browser RUM modules", () => {
  const graph = valueImports(join(SRC, "universal-native.ts"));
  assert.equal(graph.packages.has("@libo11y/rum"), false);
  assert.equal(graph.packages.has("@libo11y/web"), false);
  assert.equal(graph.packages.has("@libo11y/rum-react-native"), true);
  assert.equal(graph.packages.has("@libo11y/rum-react-native/expo"), true);
  assert.equal(graph.packages.has("@libo11y/rum-react"), true);
  assert.equal(graph.packages.has("expo-router"), true);
  assert.equal(graph.packages.has("react"), true);
  assert.deepEqual([...graph.dynamic], []);
});

test("package.json orders browser before react-native and default in exports['./universal']", () => {
  const manifest = JSON.parse(readFileSync(join(SRC, "..", "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  const universal = manifest.exports["./universal"] as Record<string, string>;
  assert.deepEqual(Object.keys(universal), ["types", "browser", "react-native", "default"]);
  assert.deepEqual(universal, {
    types: "./src/universal.ts",
    browser: "./src/universal-web.ts",
    "react-native": "./src/universal-native.ts",
    default: "./src/universal-web.ts",
  });
});
