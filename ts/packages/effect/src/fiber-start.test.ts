/**
 * Runtimes where Effect cannot restore a fiber's async context, because they have no
 * process.getBuiltinModule("node:async_hooks").AsyncResource: a Worker under nodejs_als alone, and
 * browsers. A fiber then resumes in whichever context woke it, which may be another tenant's.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HIDE = fileURLToPath(new URL("./test-support/hide-async-resource.ts", import.meta.url));
const SCOPES = fileURLToPath(new URL("./context-transform.test.ts", import.meta.url));
const LAYERS = fileURLToPath(new URL("./test-support/fiber-start-child.ts", import.meta.url));
const underBun = process.versions.bun !== undefined;

function run(args: readonly string[]): void {
  // Without this, a nested node --test reports to the outer runner and exits with 0.
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000, env });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
}

test("every scope test holds without AsyncResource", { timeout: 120_000 }, () => {
  run(underBun ? ["test", "--preload", HIDE, SCOPES] : ["--import", HIDE, "--test", SCOPES]);
});

for (const asyncResource of ["hidden", "present"]) {
  for (const layer of ["layer", "clientLayer"]) {
    for (const scenario of ["server", "foreign", "batch", "workers", "tracer", "apps"]) {
      test(`a fiber keeps the context it started in: ${scenario}, ${layer}, AsyncResource ${asyncResource}`, {
        timeout: 120_000,
      }, () => {
        const preload = asyncResource === "hidden" ? [underBun ? "--preload" : "--import", HIDE] : [];
        run([...preload, LAYERS, scenario, layer, asyncResource]);
      });
    }
  }
}

for (const [scenario, layer] of [
  ["sql", "layer"],
  ["late", "clientLayer"],
  ["client", "clientLayer"],
] as const) {
  test(`a fiber keeps the context it started in without AsyncResource: ${scenario}`, {
    timeout: 120_000,
  }, () => {
    run([underBun ? "--preload" : "--import", HIDE, LAYERS, scenario, layer, "hidden"]);
  });
}
