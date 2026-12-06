import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddErrorOptions, Rum } from "@libo11y/rum";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createBufferingRum,
  darkRum,
  type ProviderLifecycleRefs,
  runProviderEffect,
  type UniversalRumHandle,
  type UniversalRumState,
  useUniversalRum,
} from "./universal-shared.ts";

function fakeRum(opts?: {
  readonly consentGranted?: () => boolean;
  readonly throwOnFirstError?: boolean;
}): Rum & {
  readonly calls: string[];
  readonly errors: { error: unknown; opts: AddErrorOptions | undefined }[];
} {
  const calls: string[] = [];
  const errors: { error: unknown; opts: AddErrorOptions | undefined }[] = [];
  let errorAttempt = 0;
  return {
    calls,
    errors,
    sessionId: () => (opts?.consentGranted?.() === false ? undefined : "session-1"),
    identify: (userId) => void calls.push(`identify:${userId ?? "clear"}`),
    onRequestStart: () => {
      calls.push("onRequestStart");
      return () => void calls.push("offRequestStart");
    },
    startView: (v) => void calls.push(`startView:${v?.name ?? ""}`),
    setViewName: (n) => void calls.push(`setViewName:${n}`),
    viewRendered: () => void calls.push("viewRendered"),
    addAction: (n) => void calls.push(`addAction:${n}`),
    addError: (error, errorOpts) => {
      errorAttempt++;
      if (opts?.throwOnFirstError === true && errorAttempt === 1) {
        throw new Error("boom");
      }
      // Mirrors @libo11y/rum's on() consent gate.
      if (opts?.consentGranted?.() === false) return;
      errors.push({ error, opts: errorOpts });
    },
  };
}

test("darkRum is frozen and every method is a safe no-op", () => {
  assert.equal(Object.isFrozen(darkRum), true);
  assert.equal(darkRum.sessionId(), undefined);
  assert.doesNotThrow(() => {
    darkRum.identify("u1");
    const off = darkRum.onRequestStart(() => {});
    off();
    darkRum.startView({ name: "/home" });
    darkRum.setViewName("/home");
    darkRum.viewRendered();
    darkRum.addAction("click");
    darkRum.addError(new Error("ignored"), { source: "custom" });
  });
});

test("createBufferingRum bounds buffered errors and replays them in order through target.addError", () => {
  const buf = createBufferingRum(3);
  assert.equal(buf.sessionId(), undefined);
  assert.equal(buf.pendingErrors(), 0);

  // Early non-error methods are safe no-ops before attach.
  buf.identify("u1");
  buf.startView({ name: "/early" });
  buf.setViewName("/early");
  buf.viewRendered();
  buf.addAction("early-action");
  const earlyOff = buf.onRequestStart(() => {});
  earlyOff();

  const e1 = new Error("e1");
  const e2 = new Error("e2");
  const e3 = new Error("e3");
  const e4 = new Error("e4-dropped");
  buf.addError(e1, { source: "boundary", componentStack: "\n at A" });
  buf.addError(e2);
  buf.addError(e3, { source: "custom" });
  buf.addError(e4);
  assert.equal(buf.pendingErrors(), 3);

  const target = fakeRum();
  buf.attach(target);
  assert.equal(buf.pendingErrors(), 0);
  assert.deepEqual(target.calls, []);
  assert.deepEqual(target.errors, [
    { error: e1, opts: { source: "boundary", componentStack: "\n at A" } },
    { error: e2, opts: undefined },
    { error: e3, opts: { source: "custom" } },
  ]);

  // Subsequent calls forward directly to target.
  assert.equal(buf.sessionId(), "session-1");
  buf.identify("u2");
  buf.setViewName("/live");
  buf.viewRendered();
  buf.addAction("save");
  const liveOff = buf.onRequestStart(() => {});
  liveOff();
  const e5 = new Error("e5-live");
  buf.addError(e5, { source: "custom" });
  assert.deepEqual(target.calls, [
    "identify:u2",
    "setViewName:/live",
    "viewRendered",
    "addAction:save",
    "onRequestStart",
    "offRequestStart",
  ]);
  assert.equal(target.errors.length, 4);
  assert.equal(target.errors[3]?.error, e5);

  // Second attach is a no-op and never double-replays.
  const other = fakeRum();
  buf.attach(other);
  assert.equal(other.errors.length, 0);
});

test("createBufferingRum enforces consent on replay by delegating strictly to target.addError", () => {
  let granted = false;
  const target = fakeRum({ consentGranted: () => granted });
  const buf = createBufferingRum();
  buf.addError(new Error("before-consent"), { source: "boundary" });
  assert.equal(buf.pendingErrors(), 1);

  // Consent is still pending/denied at attach time: target.addError drops it.
  buf.attach(target);
  assert.equal(buf.pendingErrors(), 0);
  assert.equal(target.errors.length, 0);

  // Once consent is granted, new errors are recorded.
  granted = true;
  buf.addError(new Error("after-consent"), { source: "custom" });
  assert.equal(target.errors.length, 1);
});

test("createBufferingRum handles zero/invalid bounds, discard, and replay errors in safe mode", () => {
  const zero = createBufferingRum(0);
  zero.addError(new Error("dropped"));
  assert.equal(zero.pendingErrors(), 0);

  const invalid = createBufferingRum(Number.NaN);
  invalid.addError(new Error("dropped"));
  assert.equal(invalid.pendingErrors(), 0);

  const discarded = createBufferingRum(5);
  discarded.addError(new Error("e1"));
  assert.equal(discarded.pendingErrors(), 1);
  discarded.discard();
  assert.equal(discarded.pendingErrors(), 0);
  discarded.addError(new Error("e2"));
  assert.equal(discarded.pendingErrors(), 0);
  const target = fakeRum();
  discarded.attach(target);
  assert.equal(target.errors.length, 0);

  const throwingTarget = fakeRum({ throwOnFirstError: true });
  const resilient = createBufferingRum(5);
  resilient.addError(new Error("bad"));
  resilient.addError(new Error("good"));
  assert.doesNotThrow(() => resilient.attach(throwingTarget));
  assert.equal(throwingTarget.errors.length, 1);
});

function StateProbe(props: { readonly onState: (s: UniversalRumState) => void }): ReactNode {
  props.onState(useUniversalRum());
  return null;
}

test("useUniversalRum returns loading state outside a provider", () => {
  const seen: UniversalRumState[] = [];
  renderToStaticMarkup(createElement(StateProbe, { onState: (s) => void seen.push(s) }));
  assert.deepEqual(seen, [{ status: "loading" }]);
});

function fakeHandle(): {
  readonly handle: UniversalRumHandle;
  readonly rum: ReturnType<typeof fakeRum>;
  shutdowns: number;
} {
  const rum = fakeRum();
  const box = {
    shutdowns: 0,
    rum,
    handle: {
      rum,
      consent: {
        state: () => "granted" as const,
        grant: () => "granted" as const,
        revoke: async () => {},
        subscribe: () => () => {},
      },
      telemetry: {
        shutdown: async () => {
          box.shutdowns++;
          return { ok: true };
        },
      } as unknown as UniversalRumHandle["telemetry"],
    },
  };
  return box;
}

function emptyRefs(): ProviderLifecycleRefs {
  return {
    buffer: undefined,
    loader: undefined,
    activeLoader: undefined,
    handle: undefined,
    notifiedReady: false,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test("runProviderEffect catches rejecting custom loader, discards buffer, calls onError, and transitions to ready", async () => {
  const refs = emptyRefs();
  const buf = createBufferingRum(5);
  buf.addError(new Error("early"));
  refs.buffer = buf;
  const boom = new Error("custom loader rejected");
  refs.loader = async () => {
    throw boom;
  };

  let state: UniversalRumState = { status: "loading" };
  const setState = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state = typeof u === "function" ? u(state) : u;
  };
  const errors: unknown[] = [];

  runProviderEffect({
    hasConfig: true,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => (err) => errors.push(err),
  });
  await flushMicrotasks();

  assert.deepEqual(errors, [boom]);
  assert.equal(buf.pendingErrors(), 0);
  assert.deepEqual(state, { status: "ready" });
});

test("runProviderEffect shuts down handle on cleanup after ready and when setup finishes after cancellation", async () => {
  // Case 1: resolves while mounted, then unmounted / config removed -> shutdown called once.
  const refs1 = emptyRefs();
  const h1 = fakeHandle();
  refs1.buffer = createBufferingRum(5);
  refs1.loader = async () => h1.handle;
  let state1: UniversalRumState = { status: "loading" };
  const setState1 = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state1 = typeof u === "function" ? u(state1) : u;
  };
  const readySeen: UniversalRumHandle[] = [];

  const cleanup1 = runProviderEffect({
    hasConfig: true,
    refs: refs1,
    setState: setState1,
    onReady: () => (h) => readySeen.push(h),
    onError: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(state1.status, "ready");
  assert.equal(state1.handle, h1.handle);
  assert.equal(readySeen.length, 1);
  assert.equal(h1.shutdowns, 0);

  cleanup1?.();
  await flushMicrotasks();
  assert.equal(h1.shutdowns, 1);
  assert.equal(refs1.handle, undefined);

  // Case 2: cancelled mid-load before loader resolves -> shuts down handle immediately on resolve.
  const refs2 = emptyRefs();
  const h2 = fakeHandle();
  let resolveLate: ((h: UniversalRumHandle | undefined) => void) | undefined;
  const buf2 = createBufferingRum(5);
  buf2.addError(new Error("early"));
  refs2.buffer = buf2;
  refs2.loader = () =>
    new Promise((resolve) => {
      resolveLate = resolve;
    });
  let state2: UniversalRumState = { status: "loading" };
  const setState2 = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state2 = typeof u === "function" ? u(state2) : u;
  };

  const cleanup2 = runProviderEffect({
    hasConfig: true,
    refs: refs2,
    setState: setState2,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  cleanup2?.();
  resolveLate?.(h2.handle);
  await flushMicrotasks();

  assert.equal(h2.shutdowns, 1);
  assert.equal(buf2.pendingErrors(), 0);
  assert.equal(h2.rum.errors.length, 0);
});

test("runProviderEffect supports late config arrival (false -> true) with a fresh buffer", async () => {
  const refs = emptyRefs();
  let state: UniversalRumState = { status: "ready" };
  const setState = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state = typeof u === "function" ? u(state) : u;
  };

  // Initial mount without config.
  runProviderEffect({
    hasConfig: false,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  assert.deepEqual(state, { status: "ready" });
  assert.equal(refs.buffer, undefined);

  // Late config arrives: provider allocates a fresh buffer and loader.
  const h = fakeHandle();
  const freshBuf = createBufferingRum(5);
  freshBuf.addError(new Error("buffered-after-late-config"), { source: "boundary" });
  refs.buffer = freshBuf;
  let resolveLoader: ((v: UniversalRumHandle) => void) | undefined;
  refs.loader = () =>
    new Promise((resolve) => {
      resolveLoader = resolve;
    });

  const cleanup = runProviderEffect({
    hasConfig: true,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  assert.deepEqual(state, { status: "loading" });

  await flushMicrotasks();
  resolveLoader?.(h.handle);
  await flushMicrotasks();

  assert.equal(state.status, "ready");
  assert.equal(state.handle, h.handle);
  assert.equal(h.rum.errors.length, 1);
  assert.equal((h.rum.errors[0]?.error as Error | undefined)?.message, "buffered-after-late-config");

  cleanup?.();
  await flushMicrotasks();
  assert.equal(h.shutdowns, 1);
});

test("runProviderEffect preserves shared handle across StrictMode double-mount while load is pending", async () => {
  const refs = emptyRefs();
  const h = fakeHandle();
  let resolveLoader: ((v: UniversalRumHandle) => void) | undefined;
  const sharedPromise = new Promise<UniversalRumHandle>((resolve) => {
    resolveLoader = resolve;
  });
  const loader = (): Promise<UniversalRumHandle> => sharedPromise;
  refs.buffer = createBufferingRum(5);
  refs.loader = loader;

  let state: UniversalRumState = { status: "loading" };
  const setState = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state = typeof u === "function" ? u(state) : u;
  };
  const readyCalls: UniversalRumHandle[] = [];

  // Mount 1 -> synchronous StrictMode cleanup -> synchronous Mount 2.
  const cleanup1 = runProviderEffect({
    hasConfig: true,
    refs,
    setState,
    onReady: () => (handle) => readyCalls.push(handle),
    onError: () => undefined,
  });
  cleanup1?.();
  const cleanup2 = runProviderEffect({
    hasConfig: true,
    refs,
    setState,
    onReady: () => (handle) => readyCalls.push(handle),
    onError: () => undefined,
  });

  resolveLoader?.(h.handle);
  await flushMicrotasks();

  assert.equal(h.shutdowns, 0);
  assert.equal(state.status, "ready");
  assert.equal(state.handle, h.handle);
  assert.equal(readyCalls.length, 1);

  cleanup2?.();
  await flushMicrotasks();
  assert.equal(h.shutdowns, 1);
});
