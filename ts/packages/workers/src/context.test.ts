import assert from "node:assert/strict";
import { test } from "node:test";
import { createContextKey, ROOT_CONTEXT } from "@opentelemetry/api";
import { createContextManager } from "./context.ts";

const KEY = createContextKey("workers.test");

test("the context follows with() across awaits and timers, and leaves when it returns", async () => {
  const manager = createContextManager().enable();
  const ctx = ROOT_CONTEXT.setValue(KEY, "a");
  assert.equal(manager.active(), ROOT_CONTEXT);
  const seen = await manager.with(ctx, async () => {
    await new Promise((r) => setTimeout(r, 1));
    const inTimer = await new Promise((r) => setTimeout(() => r(manager.active().getValue(KEY)), 1));
    return [manager.active().getValue(KEY), inTimer];
  });
  assert.deepEqual(seen, ["a", "a"]);
  assert.equal(manager.active(), ROOT_CONTEXT);
  manager.disable();
});

test("with passes this and the arguments, and bind carries the context to a later call", () => {
  const manager = createContextManager().enable();
  const ctx = ROOT_CONTEXT.setValue(KEY, "b");
  const target = { n: 2 };
  const result = manager.with(
    ctx,
    function (this: typeof target, x: number) {
      return this.n * x;
    },
    target,
    21,
  );
  assert.equal(result, 42);
  const bound = manager.bind(ctx, () => manager.active().getValue(KEY));
  assert.equal(bound(), "b");
  const notAFunction = { a: 1 };
  assert.equal(manager.bind(ctx, notAFunction), notAFunction);
  manager.disable();
});

test("a disabled manager runs the function with the root context", () => {
  const manager = createContextManager();
  const ctx = ROOT_CONTEXT.setValue(KEY, "c");
  assert.equal(
    manager.with(ctx, () => manager.active()),
    ROOT_CONTEXT,
  );
  manager.enable();
  assert.equal(
    manager.with(ctx, () => manager.active().getValue(KEY)),
    "c",
  );
  manager.disable();
  assert.equal(manager.active(), ROOT_CONTEXT);
});
