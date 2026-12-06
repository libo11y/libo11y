import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rum, RumCollector } from "@libo11y/rum";
import { RumErrorBoundary, RumProvider, useRum } from "@libo11y/rum-react";
import type {
  ReactNativeRumTelemetry,
  RumReactNativeSetupOptions,
  TapsOptions,
} from "@libo11y/rum-react-native";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createUniversalRumNativeWith } from "./universal-native-core.ts";
import {
  darkRum,
  type UniversalProviderDeps,
  type UniversalRumHandle,
  type UniversalRumOptions,
  UniversalRumProviderBase,
} from "./universal-shared.ts";

function fakeCollector(name: RumCollector["name"]): RumCollector {
  return { name, start: () => () => {} };
}

function fakeNativeTelemetry(): ReactNativeRumTelemetry {
  const rum: Rum = { ...darkRum, sessionId: () => "native-session" };
  const consent: ReactNativeRumTelemetry["consent"] = {
    state: () => "granted",
    grant: () => "granted",
    revoke: async () => {},
    subscribe: () => () => {},
  };
  return {
    rum,
    consent,
    traceFetch: <F extends typeof fetch>(f: F): F => f,
  } as unknown as ReactNativeRumTelemetry;
}

const BASE_OPTIONS: UniversalRumOptions = {
  serviceName: "mobile-app",
  environment: "production",
  serviceVersion: "2.0.0",
  endpoint: "https://gateway.example.com/_o11y",
  propagateTo: ["https://api.example.com"],
  consent: { initial: "granted", respectGlobalPrivacyControl: true },
  sessionSampleRate: 0.25,
};

test("createUniversalRumNativeWith wires setupRumExpo with screens, errors, and taps defaulting accessibilityNames to true", async () => {
  const setups: (RumReactNativeSetupOptions | undefined)[] = [];
  const tapOpts: (TapsOptions | undefined)[] = [];
  let readyHandle: UniversalRumHandle | undefined;

  const loader = createUniversalRumNativeWith(
    {
      ...BASE_OPTIONS,
      clientToken: "pub-top",
      onReady: (h) => {
        readyHandle = h;
      },
    },
    {
      setupRumExpo: async (opts) => {
        setups.push(opts);
        return fakeNativeTelemetry();
      },
      screens: () => fakeCollector("views"),
      errors: () => fakeCollector("errors"),
      taps: (opts) => {
        tapOpts.push(opts);
        return fakeCollector("actions");
      },
    },
  );

  // Lazy until called.
  assert.equal(setups.length, 0);

  const [h1, h2] = await Promise.all([loader(), loader()]);
  assert.ok(h1 !== undefined);
  assert.equal(h1, h2);
  assert.equal(readyHandle, h1);
  assert.equal(h1.rum.sessionId(), "native-session");
  assert.equal(setups.length, 1);
  assert.deepEqual(tapOpts, [{ accessibilityNames: true }]);

  const setup = setups[0];
  assert.equal(setup?.serviceName, "mobile-app");
  assert.equal(setup?.environment, "production");
  assert.equal(setup?.serviceVersion, "2.0.0");
  assert.equal(setup?.endpoint, "https://gateway.example.com/_o11y");
  assert.deepEqual(setup?.consent, { initial: "granted" });
  assert.deepEqual(setup?.instrumentations, { propagateTo: ["https://api.example.com"] });
  assert.equal(setup?.rum?.clientToken, "pub-top");
  assert.equal(setup?.rum?.sessionSampleRate, 0.25);
  assert.deepEqual(
    setup?.rum?.collectors?.map((c) => c.name),
    ["views", "errors", "actions"],
  );
});

test("createUniversalRumNativeWith honors native.accessibilityNames: false and native-specific overrides", async () => {
  let capturedSetup: RumReactNativeSetupOptions | undefined;
  let capturedTaps: TapsOptions | undefined;

  const loader = createUniversalRumNativeWith(
    {
      ...BASE_OPTIONS,
      clientToken: "pub-top",
      native: {
        clientToken: "pub-native",
        accessibilityNames: false,
        initialViewName: "/boot",
        headers: { "x-native": "1" },
        resourceAttributes: { "app.platform": "expo" },
        instrumentations: { xhr: false },
      },
    },
    {
      setupRumExpo: async (opts) => {
        capturedSetup = opts;
        return fakeNativeTelemetry();
      },
      screens: () => fakeCollector("views"),
      errors: () => fakeCollector("errors"),
      taps: (opts) => {
        capturedTaps = opts;
        return fakeCollector("actions");
      },
    },
  );

  const handle = await loader();
  assert.ok(handle !== undefined);
  assert.deepEqual(capturedTaps, { accessibilityNames: false });
  assert.equal(capturedSetup?.rum?.clientToken, "pub-native");
  assert.equal(capturedSetup?.rum?.initialViewName, "/boot");
  assert.deepEqual(capturedSetup?.headers, { "x-native": "1" });
  assert.deepEqual(capturedSetup?.resourceAttributes, { "app.platform": "expo" });
  assert.deepEqual(capturedSetup?.instrumentations, {
    xhr: false,
    propagateTo: ["https://api.example.com"],
  });
});

test("createUniversalRumNativeWith safe mode catches failure, warns once, invokes onError, and resolves undefined", async () => {
  const warnings: unknown[] = [];
  const errorsSeen: unknown[] = [];
  const boom = new Error("expo native init failed");

  const loader = createUniversalRumNativeWith(
    {
      ...BASE_OPTIONS,
      onError: (err) => {
        errorsSeen.push(err);
      },
    },
    {
      setupRumExpo: async () => {
        throw boom;
      },
      screens: () => fakeCollector("views"),
      errors: () => fakeCollector("errors"),
      taps: () => fakeCollector("actions"),
      warn: (msg, err) => warnings.push([msg, err]),
    },
  );

  assert.equal(await loader(), undefined);
  assert.equal(await loader(), undefined);
  assert.equal(warnings.length, 1);
  assert.deepEqual(errorsSeen, [boom]);
});

function FakeTouchBoundary(props: { readonly children?: ReactNode }): ReactNode {
  return createElement("div", { "data-touch-boundary": "1" }, props.children);
}

function NativeChild(props: { readonly onRum: (rum: Rum | undefined) => void }): ReactNode {
  props.onRum(useRum());
  return createElement("span", null, "native-screen");
}

test("native UniversalRumProvider wraps children in TouchBoundary, RumProvider, RumErrorBoundary, and Expo Router bridge", () => {
  const routerCalls: (Rum | undefined)[] = [];
  const deps: UniversalProviderDeps = {
    createLoader: () => async () => undefined,
    RumProvider,
    RumErrorBoundary,
    TouchBoundary: FakeTouchBoundary,
    useExpoRouterRum: (rum) => {
      routerCalls.push(rum);
    },
  };

  let observedRum: Rum | undefined;
  const html = renderToStaticMarkup(
    createElement(
      UniversalRumProviderBase,
      { config: BASE_OPTIONS, deps },
      createElement(NativeChild, {
        onRum: (r) => {
          observedRum = r;
        },
      }),
    ),
  );
  assert.equal(html, '<div data-touch-boundary="1"><span>native-screen</span></div>');
  assert.ok(observedRum !== undefined && observedRum !== darkRum);
  assert.deepEqual(routerCalls, [undefined]);
});
