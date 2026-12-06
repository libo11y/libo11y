/**
 * Packed `@libo11y/rum-expo-router/universal` under jest-expo (react-native export condition):
 * resolves to universal-native.js, initializes setupRumExpo with native privacy options, and
 * mounts UniversalRumProvider with RumTouchBoundary, RumProvider, and RumErrorBoundary.
 */
import {
  createUniversalRum,
  type UniversalRumHandle,
  UniversalRumProvider,
  useUniversalRum,
} from "@libo11y/rum-expo-router/universal";
import { useRum } from "@libo11y/rum-react";
import { render, waitFor } from "@testing-library/react-native";
import { useNavigationContainerRef } from "expo-router";
import { createElement, type ReactNode } from "react";
import { Text } from "react-native";

function UniversalProbe(props: {
  readonly onRender: (status: string, sessionId: string | undefined) => void;
}): ReactNode {
  const state = useUniversalRum();
  const rum = useRum();
  props.onRender(state.status, rum?.sessionId());
  return createElement(Text, null, state.status);
}

function CaptureRumProbe(props: {
  readonly onRum: (rum: { addError(e: unknown): void } | undefined) => void;
  readonly onNavRef?: (ref: ReturnType<typeof useNavigationContainerRef>) => void;
}): ReactNode {
  const r = useRum();
  const navRef = useNavigationContainerRef();
  props.onRum(r);
  props.onNavRef?.(navRef);
  const st = useUniversalRum();
  return createElement(Text, null, st.status);
}

test("packed @libo11y/rum-expo-router/universal resolves to universal-native and runs setupRumExpo", async () => {
  const ready: UniversalRumHandle[] = [];
  const load = createUniversalRum({
    serviceName: "universal-fixture",
    environment: "test",
    endpoint: "https://gw.test/_o11y",
    consent: { initial: "granted" },
    propagateTo: ["https://api.fixture.test"],
    expoRouter: false,
    native: {
      clientToken: "pub-universal",
      accessibilityNames: false,
    },
    onReady: (h) => {
      ready.push(h);
    },
  });

  let seenStatus = "";
  let seenRumSession: string | undefined;
  let handle: UniversalRumHandle | undefined;
  try {
    const view = await render(
      createElement(
        UniversalRumProvider,
        {
          config: load,
          onReady: (h) => {
            handle = h;
          },
        },
        createElement(UniversalProbe, {
          onRender: (status, sessionId) => {
            seenStatus = status;
            seenRumSession = sessionId;
          },
        }),
      ),
    );
    await waitFor(() => expect(handle).toBeDefined());
    expect(ready).toHaveLength(1);
    expect(ready[0]).toBe(handle);
    expect(seenStatus).toBe("ready");
    expect(seenRumSession).toMatch(/^[0-9a-f-]{36}$/);
    expect(handle?.telemetry.resource.attributes["o11y.rum.platform"]).toBe("react_native");
    expect(await view.findByText("ready")).toBeTruthy();
  } finally {
    await handle?.telemetry.shutdown();
  }
});

test("UniversalRumProvider handles rejecting loader, config removal shutdown, and late config arrival", async () => {
  // 1. Rejecting custom loader: calls onError and transitions to ready with no unhandled rejection.
  const seenErrors: unknown[] = [];
  const boom = new Error("loader boom");
  const rejectingView = await render(
    createElement(
      UniversalRumProvider,
      {
        config: async () => {
          throw boom;
        },
        expoRouter: false,
        onError: (err) => {
          seenErrors.push(err);
        },
      },
      createElement(UniversalProbe, { onRender: () => {} }),
    ),
  );
  await waitFor(() => expect(seenErrors).toEqual([boom]));
  expect(await rejectingView.findByText("ready")).toBeTruthy();
  await rejectingView.unmount();

  // 2. Caller-owned loader: toggling loader -> undefined -> loader does NOT shut down the caller's handle.
  let callerSetups = 0;
  let callerShutdowns = 0;
  const mockHandle: UniversalRumHandle = {
    rum: {
      sessionId: () => "late-session",
      identify: () => {},
      onRequestStart: () => () => {},
      startView: () => {},
      setViewName: () => {},
      viewRendered: () => {},
      addAction: () => {},
      addError: () => {},
    },
    consent: {
      state: () => "granted",
      grant: () => "granted",
      revoke: async () => {},
      subscribe: () => () => {},
    },
    telemetry: {
      shutdown: async () => {
        callerShutdowns++;
        return { ok: true };
      },
    } as unknown as UniversalRumHandle["telemetry"],
  };
  let memoizedPromise: Promise<UniversalRumHandle> | undefined;
  const callerLoader = (): Promise<UniversalRumHandle> => {
    memoizedPromise ??= (async () => {
      callerSetups++;
      return mockHandle;
    })();
    return memoizedPromise;
  };

  let lastSession: string | undefined;
  const view = await render(
    createElement(
      UniversalRumProvider,
      { expoRouter: false },
      createElement(UniversalProbe, {
        onRender: (_status, sessionId) => {
          lastSession = sessionId;
        },
      }),
    ),
  );
  expect(await view.findByText("ready")).toBeTruthy();
  expect(lastSession).toBeUndefined();

  // Late config arrival (undefined -> caller loader).
  await view.rerender(
    createElement(
      UniversalRumProvider,
      {
        config: callerLoader,
        expoRouter: false,
      },
      createElement(UniversalProbe, {
        onRender: (_status, sessionId) => {
          lastSession = sessionId;
        },
      }),
    ),
  );
  await waitFor(() => expect(lastSession).toBe("late-session"));
  expect(callerSetups).toBe(1);
  expect(callerShutdowns).toBe(0);

  // Removing caller loader detaches without shutting down caller's handle.
  await view.rerender(
    createElement(
      UniversalRumProvider,
      { expoRouter: false },
      createElement(UniversalProbe, {
        onRender: (_status, sessionId) => {
          lastSession = sessionId;
        },
      }),
    ),
  );
  await waitFor(() => expect(lastSession).toBeUndefined());
  expect(callerShutdowns).toBe(0);

  // Re-attaching the same caller loader reuses the live handle without a second setup.
  await view.rerender(
    createElement(
      UniversalRumProvider,
      {
        config: callerLoader,
        expoRouter: false,
      },
      createElement(UniversalProbe, {
        onRender: (_status, sessionId) => {
          lastSession = sessionId;
        },
      }),
    ),
  );
  await waitFor(() => expect(lastSession).toBe("late-session"));
  expect(callerSetups).toBe(1);
  expect(callerShutdowns).toBe(0);
  await view.unmount();
  expect(callerShutdowns).toBe(0);

  // 3. Provider-owned options-object config shuts down automatically on removal.
  let ownedHandle: UniversalRumHandle | undefined;
  const ownedView = await render(
    createElement(
      UniversalRumProvider,
      {
        config: {
          serviceName: "owned-fixture",
          environment: "test",
          endpoint: "https://gw.test/_o11y",
          consent: { initial: "granted" },
          expoRouter: false,
          native: { clientToken: "pub-owned", accessibilityNames: false },
        },
        onReady: (h) => {
          ownedHandle = h;
        },
      },
      createElement(UniversalProbe, { onRender: () => {} }),
    ),
  );
  await waitFor(() => expect(ownedHandle).toBeDefined());
  // Removing options-object config shuts down the owned handle (which releases core's setup guard).
  await ownedView.rerender(
    createElement(
      UniversalRumProvider,
      { expoRouter: false },
      createElement(UniversalProbe, { onRender: () => {} }),
    ),
  );
  // Supplying a fresh options-object config succeeds after prior shutdown settles (no ALREADY_SETUP).
  let secondOwnedHandle: UniversalRumHandle | undefined;
  await ownedView.rerender(
    createElement(
      UniversalRumProvider,
      {
        config: {
          serviceName: "owned-fixture-2",
          environment: "test",
          endpoint: "https://gw.test/_o11y",
          consent: { initial: "granted" },
          expoRouter: false,
          native: { clientToken: "pub-owned", accessibilityNames: false },
        },
        onReady: (h) => {
          secondOwnedHandle = h;
        },
      },
      createElement(UniversalProbe, { onRender: () => {} }),
    ),
  );
  await waitFor(() => expect(secondOwnedHandle).toBeDefined());
  expect(secondOwnedHandle).not.toBe(ownedHandle);

  // 4. Direct config switches: loaderA -> loaderB (fresh buffer isolates early errors) -> options (onReady fires),
  //    and rerendering options with expoRouter flipped from false -> true does not desync bridge mounting.
  const makeFakeHandle = (id: string) => {
    const errors: unknown[] = [];
    const h: UniversalRumHandle = {
      rum: {
        sessionId: () => id,
        identify: () => {},
        onRequestStart: () => () => {},
        startView: () => {},
        setViewName: () => {},
        viewRendered: () => {},
        addAction: () => {},
        addError: (err) => {
          errors.push(err);
        },
      },
      consent: {
        state: () => "granted",
        grant: () => "granted",
        revoke: async () => {},
        subscribe: () => () => {},
      },
      telemetry: {
        shutdown: async () => ({ ok: true }),
      } as unknown as UniversalRumHandle["telemetry"],
    };
    return { h, errors };
  };

  await ownedView.unmount();
  await secondOwnedHandle?.telemetry.shutdown();

  const a = makeFakeHandle("session-a");
  const b = makeFakeHandle("session-b");
  let resolveB!: (h: UniversalRumHandle) => void;
  const loaderA = async () => a.h;
  const loaderB = () =>
    new Promise<UniversalRumHandle>((res) => {
      resolveB = res;
    });
  let currentRum: { addError(e: unknown): void } | undefined;
  const readyHandles: UniversalRumHandle[] = [];
  const captureRum = (r: { addError(e: unknown): void } | undefined): void => {
    currentRum = r;
  };

  const switchView = await render(
    createElement(
      UniversalRumProvider,
      {
        config: loaderA,
        expoRouter: false,
        onReady: (h) => readyHandles.push(h),
      },
      createElement(CaptureRumProbe, { onRum: captureRum }),
    ),
  );
  await waitFor(() => expect(readyHandles).toHaveLength(1));
  expect(readyHandles[0]).toBe(a.h);

  // Switch directly loaderA -> loaderB: early error while loaderB is pending must buffer for B, never hit A.
  await switchView.rerender(
    createElement(
      UniversalRumProvider,
      {
        config: loaderB,
        expoRouter: false,
        onReady: (h) => readyHandles.push(h),
      },
      createElement(CaptureRumProbe, { onRum: captureRum }),
    ),
  );
  const earlyErr = new Error("during-b-load");
  currentRum?.addError(earlyErr);
  expect(a.errors).toEqual([]);
  resolveB(b.h);
  await waitFor(() => expect(readyHandles).toHaveLength(2));
  expect(readyHandles[1]).toBe(b.h);
  expect(b.errors).toEqual([earlyErr]);

  // Switch directly loaderB -> owned options: onReady must fire for the new owned handle.
  const ownedOpts = {
    serviceName: "switch-owned",
    environment: "test",
    endpoint: "https://gw.test/_o11y",
    consent: { initial: "granted" as const },
    expoRouter: false,
    native: { clientToken: "pub-switch", accessibilityNames: false },
  };
  let navRef: ReturnType<typeof useNavigationContainerRef> | undefined;
  const captureNavRef = (ref: ReturnType<typeof useNavigationContainerRef>): void => {
    navRef = ref;
  };
  await switchView.rerender(
    createElement(
      UniversalRumProvider,
      {
        config: ownedOpts,
        onReady: (h) => readyHandles.push(h),
      },
      createElement(CaptureRumProbe, { onRum: captureRum, onNavRef: captureNavRef }),
    ),
  );
  await waitFor(() => expect(readyHandles).toHaveLength(3));
  const switchedOwned = readyHandles[2];
  expect(switchedOwned).not.toBe(b.h);

  // Rerendering the active owned options with expoRouter flipped to true keeps expoRouter locked to false
  // so ExpoRouterBridge never mounts and never registers a navigation state listener.
  expect(navRef).toBeDefined();
  const addListenerSpy = jest.spyOn(navRef as NonNullable<typeof navRef>, "addListener");
  try {
    await switchView.rerender(
      createElement(
        UniversalRumProvider,
        {
          config: { ...ownedOpts, expoRouter: true },
          onReady: (h) => readyHandles.push(h),
        },
        createElement(CaptureRumProbe, { onRum: captureRum, onNavRef: captureNavRef }),
      ),
    );
    expect(addListenerSpy).not.toHaveBeenCalled();
  } finally {
    addListenerSpy.mockRestore();
  }

  await switchView.unmount();
  await switchedOwned?.telemetry.shutdown();
});
