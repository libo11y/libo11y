import assert from "node:assert/strict";
import { test } from "node:test";
import { combineAbortSignals, timeoutSignal } from "./abort.ts";

test("timeoutSignal aborts after ms with native AbortSignal.timeout and manual fallback without DOMException", async (t) => {
  const native = timeoutSignal(15);
  try {
    await new Promise<void>((resolve) => {
      native.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    assert.equal(native.signal.aborted, true);
  } finally {
    native.dispose();
  }

  // Fractional timeout values clamp to finite integers so AbortSignal.timeout never throws on Node or Bun.
  const fractional = timeoutSignal(10.5);
  try {
    assert.equal(fractional.signal.aborted, false);
    await new Promise<void>((resolve) => {
      fractional.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    assert.equal(fractional.signal.aborted, true);
  } finally {
    fractional.dispose();
  }

  const savedTimeout = AbortSignal.timeout;
  const savedDom = Object.getOwnPropertyDescriptor(globalThis, "DOMException");
  t.after(() => {
    AbortSignal.timeout = savedTimeout;
    if (savedDom !== undefined) Object.defineProperty(globalThis, "DOMException", savedDom);
  });
  (AbortSignal as { timeout?: unknown }).timeout = undefined;
  Object.defineProperty(globalThis, "DOMException", { value: undefined, configurable: true, writable: true });

  const fallback = timeoutSignal(15);
  try {
    await new Promise<void>((resolve) => {
      fallback.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    assert.equal(fallback.signal.aborted, true);
    assert.ok(fallback.signal.reason instanceof Error);
    assert.equal(fallback.signal.reason.name, "TimeoutError");
  } finally {
    fallback.dispose();
  }
});

test("combineAbortSignals merges signals natively and with manual fallback", (t) => {
  const empty = combineAbortSignals([undefined]);
  assert.equal(empty.signal.aborted, false);
  empty.dispose();

  const singleController = new AbortController();
  const single = combineAbortSignals([undefined, singleController.signal]);
  assert.equal(single.signal, singleController.signal);
  single.dispose();

  const a = new AbortController();
  const b = new AbortController();
  const merged = combineAbortSignals([a.signal, b.signal]);
  assert.equal(merged.signal.aborted, false);
  b.abort(new Error("from-b"));
  assert.equal(merged.signal.aborted, true);
  assert.equal((merged.signal.reason as Error).message, "from-b");
  merged.dispose();

  const savedAny = AbortSignal.any;
  t.after(() => {
    AbortSignal.any = savedAny;
  });
  (AbortSignal as { any?: unknown }).any = undefined;

  const c = new AbortController();
  const d = new AbortController();
  const fb = combineAbortSignals([c.signal, d.signal]);
  c.abort(new Error("from-c"));
  assert.equal(fb.signal.aborted, true);
  assert.equal((fb.signal.reason as Error).message, "from-c");
  fb.dispose();

  const preAborted = new AbortController();
  preAborted.abort(new Error("already"));
  const fresh = new AbortController();
  const pre = combineAbortSignals([preAborted.signal, fresh.signal]);
  assert.equal(pre.signal.aborted, true);
  assert.equal((pre.signal.reason as Error).message, "already");
  pre.dispose();
});
