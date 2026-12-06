import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddErrorOptions, Rum } from "@libo11y/rum";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createBufferingRum,
  createMemoizedSafeLoader,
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
    owned: false,
    ownedHandle: undefined,
    pendingShutdown: Promise.resolve(),
    notifiedReady: false,
    warnedExpoRouterMismatch: false,
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("createMemoizedSafeLoader clears its cached promise once explicit shutdown() settles", async () => {
  let runs = 0;
  let resolveShutdown: (() => void) | undefined;
  const loader = createMemoizedSafeLoader(async () => {
    runs++;
    const rum = fakeRum();
    return {
      rum,
      consent: {
        state: () => "granted" as const,
        grant: () => "granted" as const,
        revoke: async () => {},
        subscribe: () => () => {},
      },
      telemetry: {
        shutdown: () =>
          new Promise((resolve) => {
            resolveShutdown = () => resolve({ ok: true });
          }),
      } as unknown as UniversalRumHandle["telemetry"],
    };
  }, {});

  const h1 = await loader();
  assert.ok(h1 !== undefined);
  assert.equal(await loader(), h1);
  assert.equal(runs, 1);

  const shuttingDown = h1.telemetry.shutdown();
  // Still shutting down: cached promise is not cleared until shutdown settles.
  assert.equal(await loader(), h1);
  resolveShutdown?.();
  await shuttingDown;
  await flushMicrotasks();

  const h2 = await loader();
  assert.ok(h2 !== undefined && h2 !== h1);
  assert.equal(runs, 2);
});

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
    owned: false,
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

test("runProviderEffect shuts down owned handles on cleanup and after cancellation, never caller-owned loaders", async () => {
  // Case 1 (owned): resolves while mounted, then unmounted -> shutdown called once.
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
    owned: true,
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
  assert.equal(refs1.ownedHandle, undefined);

  // Case 2 (owned): cancelled mid-load before loader resolves -> shuts down handle immediately on resolve.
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
    owned: true,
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
  assert.equal(h2.rum.errors.length, 0);

  // Case 3 (caller-owned loader): loader -> undefined -> loader keeps setups=1, shutdowns=0, handle alive.
  let setups = 0;
  const callerBox = fakeHandle();
  const callerLoader = createMemoizedSafeLoader(async () => {
    setups++;
    return callerBox.handle;
  }, {});
  const refs3 = emptyRefs();
  refs3.buffer = createBufferingRum(5);
  refs3.loader = callerLoader;
  let state3: UniversalRumState = { status: "loading" };
  const setState3 = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state3 = typeof u === "function" ? u(state3) : u;
  };

  const cleanup3a = runProviderEffect({
    hasConfig: true,
    owned: false,
    refs: refs3,
    setState: setState3,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(setups, 1);
  assert.equal(callerBox.shutdowns, 0);
  assert.equal(state3.handle, callerBox.handle);

  // Toggle to undefined: provider detaches without shutting down caller's handle.
  cleanup3a?.();
  runProviderEffect({
    hasConfig: false,
    owned: false,
    refs: refs3,
    setState: setState3,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(callerBox.shutdowns, 0);
  assert.deepEqual(state3, { status: "ready" });

  // Toggle back to the same caller loader: reuses live handle cleanly.
  refs3.buffer = createBufferingRum(5);
  refs3.loader = callerLoader;
  const cleanup3b = runProviderEffect({
    hasConfig: true,
    owned: false,
    refs: refs3,
    setState: setState3,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(setups, 1);
  assert.equal(callerBox.shutdowns, 0);
  assert.equal(state3.handle, callerBox.handle);

  cleanup3b?.();
  await flushMicrotasks();
  assert.equal(callerBox.shutdowns, 0);
});

test("runProviderEffect serializes owned setup #2 after async shutdown #1 settles (no ALREADY_SETUP race)", async () => {
  const events: string[] = [];
  let resolveShutdown1: (() => void) | undefined;
  const rum1 = fakeRum();
  const h1: UniversalRumHandle = {
    rum: rum1,
    consent: {
      state: () => "granted",
      grant: () => "granted",
      revoke: async () => {},
      subscribe: () => () => {},
    },
    telemetry: {
      shutdown: () => {
        events.push("shutdown-1-start");
        return new Promise((resolve) => {
          resolveShutdown1 = () => {
            events.push("shutdown-1-end");
            resolve({ ok: true });
          };
        });
      },
    } as unknown as UniversalRumHandle["telemetry"],
  };
  const h2 = fakeHandle();

  const refs = emptyRefs();
  refs.buffer = createBufferingRum(5);
  refs.loader = async () => {
    events.push("setup-1");
    return h1;
  };
  let state: UniversalRumState = { status: "loading" };
  const setState = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state = typeof u === "function" ? u(state) : u;
  };

  // Mount 1 with options object.
  const cleanup1 = runProviderEffect({
    hasConfig: true,
    owned: true,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(state.handle, h1);

  // Rapid toggle options -> undefined -> options while shutdown #1 is still async-pending.
  cleanup1?.();
  runProviderEffect({
    hasConfig: false,
    owned: false,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  refs.buffer = createBufferingRum(5);
  refs.loader = async () => {
    events.push("setup-2");
    return h2.handle;
  };
  const cleanup2 = runProviderEffect({
    hasConfig: true,
    owned: true,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();

  // Setup #2 MUST NOT have started yet because shutdown #1 has not finished!
  assert.deepEqual(events, ["setup-1", "shutdown-1-start"]);

  // Finish shutdown #1: setup #2 now starts cleanly.
  resolveShutdown1?.();
  await flushMicrotasks();
  assert.deepEqual(events, ["setup-1", "shutdown-1-start", "shutdown-1-end", "setup-2"]);
  assert.equal(state.handle, h2.handle);

  cleanup2?.();
  await flushMicrotasks();
  assert.equal(h2.shutdowns, 1);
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
    owned: false,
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
    owned: true,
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

test("runProviderEffect preserves shared handle across StrictMode double-mount and never double-fires onError or touches newer buffer", async () => {
  // 1. StrictMode double-mount with pending resolve.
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

  const cleanup1 = runProviderEffect({
    hasConfig: true,
    owned: true,
    refs,
    setState,
    onReady: () => (handle) => readyCalls.push(handle),
    onError: () => undefined,
  });
  cleanup1?.();
  const cleanup2 = runProviderEffect({
    hasConfig: true,
    owned: true,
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

  // 2. StrictMode double-mount with rejecting custom loader: onError fires once, cancelled run touches nothing.
  const refsRej = emptyRefs();
  let reject1: ((e: unknown) => void) | undefined;
  let resolve2: ((v: UniversalRumHandle) => void) | undefined;
  let calls = 0;
  const buf2 = createBufferingRum(5);
  buf2.addError(new Error("buffered-for-mount-2"));
  const boom = new Error("mount-1-failed");
  const liveH = fakeHandle();

  const flakeyLoader = (): Promise<UniversalRumHandle> => {
    calls++;
    if (calls === 1) {
      return new Promise((_res, rej) => {
        reject1 = rej;
      });
    }
    return new Promise((res) => {
      resolve2 = res;
    });
  };
  refsRej.buffer = buf2;
  refsRej.loader = flakeyLoader;
  let stateRej: UniversalRumState = { status: "loading" };
  const setStateRej = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    stateRej = typeof u === "function" ? u(stateRej) : u;
  };
  const errorsSeen: unknown[] = [];

  const cleanRej1 = runProviderEffect({
    hasConfig: true,
    owned: false,
    refs: refsRej,
    setState: setStateRej,
    onReady: () => undefined,
    onError: () => (e) => errorsSeen.push(e),
  });
  await flushMicrotasks(); // mount 1 has called flakeyLoader()
  cleanRej1?.();

  // Mount 2 starts while mount 1 is still pending, then mount 1 rejects.
  const cleanRej2 = runProviderEffect({
    hasConfig: true,
    owned: false,
    refs: refsRej,
    setState: setStateRej,
    onReady: () => undefined,
    onError: () => (e) => errorsSeen.push(e),
  });
  await flushMicrotasks();
  reject1?.(boom);
  await flushMicrotasks();

  // Cancelled mount 1 must NOT call onError and must NOT discard buf2!
  assert.deepEqual(errorsSeen, []);
  assert.equal(buf2.pendingErrors(), 1);
  assert.equal(stateRej.status, "loading");

  // Mount 2 resolves and replays buf2 cleanly.
  resolve2?.(liveH.handle);
  await flushMicrotasks();
  assert.equal(stateRej.status, "ready");
  assert.equal(stateRej.handle, liveH.handle);
  assert.equal(liveH.rum.errors.length, 1);
  cleanRej2?.();
});

test("createMemoizedSafeLoader clears cache on rejecting shutdown without triggering unhandledRejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let calls = 0;
    const shutdownErr = new Error("shutdown failed");
    const h1 = fakeHandle();
    const h2 = fakeHandle();
    const failingTelemetry = {
      ...h1.handle.telemetry,
      shutdown: () => Promise.reject(shutdownErr),
    };
    const h1Failing: UniversalRumHandle = {
      ...h1.handle,
      telemetry: failingTelemetry as UniversalRumHandle["telemetry"],
    };

    const loader = createMemoizedSafeLoader(
      async () => {
        calls++;
        return calls === 1 ? h1Failing : h2.handle;
      },
      { warn: () => {} },
    );

    const first = await loader();
    assert.equal(first, h1Failing);
    await assert.rejects(() => first.telemetry.shutdown(), /shutdown failed/);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, [], "wrapped shutdown must not emit unhandledRejection");

    const second = await loader();
    assert.equal(second, h2.handle, "failed shutdown still clears memoized loader cache");
    assert.equal(calls, 2);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("runProviderEffect waits for pending owned shutdown before starting a callerLoader and tolerates sync-throwing shutdown", async () => {
  const events: string[] = [];
  let releaseShutdown!: () => void;
  const h1 = fakeHandle();
  const h2 = fakeHandle();
  const slowTelemetry = {
    ...h1.handle.telemetry,
    shutdown: () =>
      new Promise<void>((resolve) => {
        events.push("owned-shutdown-start");
        releaseShutdown = () => {
          events.push("owned-shutdown-done");
          resolve();
        };
      }),
  };
  const slowOwned: UniversalRumHandle = {
    ...h1.handle,
    telemetry: slowTelemetry as unknown as UniversalRumHandle["telemetry"],
  };

  const refs = emptyRefs();
  refs.buffer = createBufferingRum(5);
  refs.loader = async () => slowOwned;
  refs.owned = true;
  let state: UniversalRumState = { status: "loading" };
  const setState = (u: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)): void => {
    state = typeof u === "function" ? u(state) : u;
  };

  const cleanupOwned = runProviderEffect({
    hasConfig: true,
    owned: true,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(state.handle, slowOwned);

  // Switch directly from owned options to a callerLoader: cleanup starts slow shutdown.
  cleanupOwned?.();
  await flushMicrotasks();
  assert.deepEqual(events, ["owned-shutdown-start"]);

  const callerLoader = async (): Promise<UniversalRumHandle> => {
    events.push("caller-loader-start");
    return h2.handle;
  };
  refs.buffer = createBufferingRum(5);
  refs.loader = callerLoader;
  refs.owned = false;
  refs.notifiedReady = false;

  const cleanupCaller = runProviderEffect({
    hasConfig: true,
    owned: false,
    callerLoader,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  // callerLoader MUST wait for owned shutdown to settle before invoking.
  assert.deepEqual(events, ["owned-shutdown-start"]);

  releaseShutdown();
  await flushMicrotasks();
  assert.deepEqual(events, ["owned-shutdown-start", "owned-shutdown-done", "caller-loader-start"]);
  assert.equal(state.handle, h2.handle);
  cleanupCaller?.();

  // Sync-throwing shutdown on an owned handle must not poison pendingShutdown.
  const hThrow = fakeHandle();
  const throwingOwned: UniversalRumHandle = {
    ...hThrow.handle,
    telemetry: {
      ...hThrow.handle.telemetry,
      shutdown: () => {
        throw new Error("sync shutdown boom");
      },
    } as UniversalRumHandle["telemetry"],
  };
  refs.buffer = createBufferingRum(5);
  refs.loader = async () => throwingOwned;
  refs.owned = true;
  refs.notifiedReady = false;
  const cleanThrow = runProviderEffect({
    hasConfig: true,
    owned: true,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  cleanThrow?.();
  await flushMicrotasks();

  let nextRan = false;
  refs.buffer = createBufferingRum(5);
  refs.loader = async () => {
    nextRan = true;
    return h2.handle;
  };
  refs.owned = false;
  refs.notifiedReady = false;
  const cleanNext = runProviderEffect({
    hasConfig: true,
    owned: false,
    callerLoader: refs.loader,
    refs,
    setState,
    onReady: () => undefined,
    onError: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(nextRan, true);
  cleanNext?.();
});
