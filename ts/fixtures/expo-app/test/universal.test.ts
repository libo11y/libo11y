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

test("packed @libo11y/rum-expo-router/universal resolves to universal-native and runs setupRumExpo", async () => {
  const ready: UniversalRumHandle[] = [];
  const load = createUniversalRum({
    serviceName: "universal-fixture",
    environment: "test",
    endpoint: "https://gw.test/_o11y",
    consent: { initial: "granted" },
    propagateTo: ["https://api.fixture.test"],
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
          expoRouter: false,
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

  // 2. Late config arrival (undefined -> defined) followed by config removal (defined -> undefined) calling shutdown().
  let shutdowns = 0;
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
        shutdowns++;
        return { ok: true };
      },
    } as unknown as UniversalRumHandle["telemetry"],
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

  await view.rerender(
    createElement(
      UniversalRumProvider,
      {
        config: async () => mockHandle,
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
  expect(shutdowns).toBe(0);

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
  await waitFor(() => expect(shutdowns).toBe(1));
  await view.unmount();
});
