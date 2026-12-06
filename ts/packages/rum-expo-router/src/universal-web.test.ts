import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rum, RumCollector, RumSetupOptions, RumTelemetry } from "@libo11y/rum";
import { RumErrorBoundary, RumProvider, useRum } from "@libo11y/rum-react";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  darkRum,
  type UniversalProviderDeps,
  type UniversalRumHandle,
  type UniversalRumOptions,
  UniversalRumProviderBase,
  type UniversalRumState,
  useUniversalRum,
} from "./universal-shared.ts";
import {
  afterFirstPaint,
  createUniversalRumWebWith,
  type DocumentLike,
  type UniversalWebRumImport,
} from "./universal-web-core.ts";

function fakeCollector(name: RumCollector["name"]): RumCollector {
  return { name, start: () => () => {} };
}

function fakeTelemetry(): RumTelemetry {
  const rum: Rum = { ...darkRum, sessionId: () => "web-session" };
  const consent: RumTelemetry["consent"] = {
    state: () => "granted",
    grant: () => "granted",
    revoke: async () => {},
    subscribe: () => () => {},
  };
  return {
    rum,
    consent,
  } as unknown as RumTelemetry;
}

function fakeWebRumImport(opts?: {
  readonly onViews?: (options?: { readonly history?: boolean }) => void;
  readonly onSetup?: (options?: RumSetupOptions) => void;
  readonly rejectSetup?: unknown;
}): UniversalWebRumImport {
  return {
    views: (viewOpts) => {
      opts?.onViews?.(viewOpts);
      return fakeCollector("views");
    },
    actions: () => fakeCollector("actions"),
    errors: () => fakeCollector("errors"),
    vitals: () => fakeCollector("vitals"),
    resources: () => fakeCollector("resources"),
    longAnimationFrames: () => fakeCollector("long_animation_frames"),
    setupRum: async (options) => {
      opts?.onSetup?.(options);
      if (opts?.rejectSetup !== undefined) throw opts.rejectSetup;
      return fakeTelemetry();
    },
  };
}

const BASE_OPTIONS: UniversalRumOptions = {
  serviceName: "web-app",
  environment: "staging",
  serviceVersion: "1.2.3",
  endpoint: "/_o11y",
  propagateTo: ["https://api.example.com"],
  consent: { initial: "pending", respectGlobalPrivacyControl: true },
  sessionSampleRate: 0.5,
};

test("afterFirstPaint waits for requestAnimationFrame and then setTimeout(0)", async () => {
  const order: string[] = [];
  let rafCb: (() => void) | undefined;
  let timerCb: (() => void) | undefined;

  const p = afterFirstPaint({
    requestAnimationFrame: (cb) => {
      order.push("raf-scheduled");
      rafCb = cb;
    },
    setTimeout: (cb, ms) => {
      order.push(`timer-scheduled:${ms}`);
      timerCb = cb;
    },
  });

  assert.deepEqual(order, ["raf-scheduled"]);
  rafCb?.();
  assert.deepEqual(order, ["raf-scheduled", "timer-scheduled:0"]);
  timerCb?.();
  await p;
});

test("afterFirstPaint falls back to setTimeout(0) when requestAnimationFrame is unavailable", async () => {
  const delays: number[] = [];
  await afterFirstPaint({
    requestAnimationFrame: undefined,
    setTimeout: (cb, ms) => {
      delays.push(ms);
      cb();
    },
  });
  assert.deepEqual(delays, [0]);
});

test("createUniversalRumWebWith guards SSR when document is undefined without warning", async () => {
  let doc: DocumentLike | undefined;
  let imports = 0;
  let paints = 0;
  const warnings: unknown[] = [];

  const loader = createUniversalRumWebWith(BASE_OPTIONS, {
    getDocument: () => doc,
    afterFirstPaint: async () => {
      paints++;
    },
    importRum: async () => {
      imports++;
      return fakeWebRumImport();
    },
    warn: (msg, err) => warnings.push([msg, err]),
  });

  // SSR: document is undefined -> returns undefined with zero side effects.
  assert.equal(await loader(), undefined);
  assert.equal(imports, 0);
  assert.equal(paints, 0);
  assert.equal(warnings.length, 0);

  // Client hydration later: document exists -> initializes once cleanly.
  doc = { documentElement: { setAttribute: () => {} } };
  const handle = await loader();
  assert.ok(handle !== undefined);
  assert.equal(handle.rum.sessionId(), "web-session");
  assert.equal(imports, 1);
  assert.equal(paints, 1);
});

test("createUniversalRumWebWith applies data-o11y-mask before paint, waits for paint, and wires setupRum", async () => {
  const events: string[] = [];
  const attrs: Record<string, string> = {};
  let capturedSetup: RumSetupOptions | undefined;
  let readyHandle: UniversalRumHandle | undefined;

  const loader = createUniversalRumWebWith(
    {
      ...BASE_OPTIONS,
      clientToken: "top-token",
      onReady: (h) => {
        events.push("onReady");
        readyHandle = h;
      },
      web: {
        maskRoot: true,
        clientToken: "web-token",
        headers: { "x-app": "1" },
        resourceAttributes: { "app.tier": "web" },
      },
    },
    {
      getDocument: () => ({
        documentElement: {
          setAttribute: (name, value) => {
            events.push(`attr:${name}=${value}`);
            attrs[name] = value;
          },
        },
      }),
      afterFirstPaint: async () => {
        events.push("afterFirstPaint");
      },
      importRum: async () => {
        events.push("importRum");
        return fakeWebRumImport({
          onSetup: (opts) => {
            events.push("setupRum");
            capturedSetup = opts;
          },
        });
      },
    },
  );

  // Lazy: nothing runs until loader() is invoked.
  assert.deepEqual(events, []);

  const [h1, h2] = await Promise.all([loader(), loader()]);
  assert.ok(h1 !== undefined);
  assert.equal(h1, h2, "loader memoizes concurrent calls");
  assert.equal(readyHandle, h1);
  assert.deepEqual(attrs, { "data-o11y-mask": "" });
  assert.deepEqual(events, ["attr:data-o11y-mask=", "afterFirstPaint", "importRum", "setupRum", "onReady"]);

  assert.equal(capturedSetup?.serviceName, "web-app");
  assert.equal(capturedSetup?.environment, "staging");
  assert.equal(capturedSetup?.serviceVersion, "1.2.3");
  assert.equal(capturedSetup?.endpoint, "/_o11y");
  assert.deepEqual(capturedSetup?.instrumentations, { propagateTo: ["https://api.example.com"] });
  assert.deepEqual(capturedSetup?.consent, { initial: "pending", respectGlobalPrivacyControl: true });
  assert.deepEqual(capturedSetup?.headers, { "x-app": "1" });
  assert.deepEqual(capturedSetup?.resourceAttributes, { "app.tier": "web" });
  assert.equal(capturedSetup?.rum?.clientToken, "web-token");
  assert.equal(capturedSetup?.rum?.sessionSampleRate, 0.5);
  assert.deepEqual(
    capturedSetup?.rum?.collectors?.map((c) => c.name),
    ["views", "actions", "errors", "vitals", "resources"],
  );
});

test("createUniversalRumWebWith skips maskRoot when false, skips paint when disabled, and supports collector factory", async () => {
  let setAttrCalls = 0;
  let paintCalls = 0;
  let capturedSetup: RumSetupOptions | undefined;

  const loader = createUniversalRumWebWith(
    {
      ...BASE_OPTIONS,
      web: {
        maskRoot: false,
        deferUntilFirstPaint: false,
        collectors: (m) => [m.views(), m.errors(), m.longAnimationFrames()],
      },
    },
    {
      getDocument: () => ({
        documentElement: {
          setAttribute: () => {
            setAttrCalls++;
          },
        },
      }),
      afterFirstPaint: async () => {
        paintCalls++;
      },
      importRum: async () =>
        fakeWebRumImport({
          onSetup: (opts) => {
            capturedSetup = opts;
          },
        }),
    },
  );

  const handle = await loader();
  assert.ok(handle !== undefined);
  assert.equal(setAttrCalls, 0);
  assert.equal(paintCalls, 0);
  assert.deepEqual(
    capturedSetup?.rum?.collectors?.map((c) => c.name),
    ["views", "errors", "long_animation_frames"],
  );
});

test("createUniversalRumWebWith safe mode catches failures, warns once, calls onError, and resolves undefined", async () => {
  const warnings: { msg: string; err: unknown }[] = [];
  const errorsSeen: unknown[] = [];
  const boom = new Error("setup failed");

  const loader = createUniversalRumWebWith(
    {
      ...BASE_OPTIONS,
      onError: (err) => {
        errorsSeen.push(err);
        throw new Error("callback threw too");
      },
      web: { deferUntilFirstPaint: false },
    },
    {
      getDocument: () => ({ documentElement: { setAttribute: () => {} } }),
      afterFirstPaint: async () => {},
      importRum: async () => fakeWebRumImport({ rejectSetup: boom }),
      warn: (msg, err) => warnings.push({ msg, err }),
    },
  );

  assert.equal(await loader(), undefined);
  assert.equal(await loader(), undefined);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.err, boom);
  assert.deepEqual(errorsSeen, [boom]);
});

function WebProbe(props: {
  readonly onRender: (rum: Rum | undefined, state: UniversalRumState) => void;
}): ReactNode {
  props.onRender(useRum(), useUniversalRum());
  return createElement("span", null, "ok");
}

test("createUniversalRumWebWith configures views({ history: false }) by default and views({ history: true }) when expoRouter is false", async () => {
  const defaultViewOpts: ({ readonly history?: boolean } | undefined)[] = [];
  const defaultLoader = createUniversalRumWebWith(
    { ...BASE_OPTIONS, web: { deferUntilFirstPaint: false } },
    {
      getDocument: () => ({ documentElement: { setAttribute: () => {} } }),
      afterFirstPaint: async () => {},
      importRum: async () =>
        fakeWebRumImport({
          onViews: (o) => {
            defaultViewOpts.push(o);
          },
        }),
    },
  );
  await defaultLoader();
  assert.deepEqual(defaultViewOpts, [{ history: false }]);

  const noRouterViewOpts: ({ readonly history?: boolean } | undefined)[] = [];
  const noRouterLoader = createUniversalRumWebWith(
    { ...BASE_OPTIONS, expoRouter: false, web: { deferUntilFirstPaint: false } },
    {
      getDocument: () => ({ documentElement: { setAttribute: () => {} } }),
      afterFirstPaint: async () => {},
      importRum: async () =>
        fakeWebRumImport({
          onViews: (o) => {
            noRouterViewOpts.push(o);
          },
        }),
    },
  );
  await noRouterLoader();
  assert.deepEqual(noRouterViewOpts, [{ history: true }]);
});

function BlockingBoundary(): ReactNode {
  return createElement("div", null, "blocked");
}

test("web UniversalRumProvider forwards expoRouter prop into createLoader and places ExpoRouterBridge inside RumErrorBoundary", () => {
  const capturedOptions: UniversalRumOptions[] = [];
  const deps: UniversalProviderDeps = {
    createLoader: (opts) => {
      capturedOptions.push(opts);
      return async () => undefined;
    },
    RumProvider,
    RumErrorBoundary,
    useExpoRouterRum: () => {},
  };

  renderToStaticMarkup(
    createElement(
      UniversalRumProviderBase,
      { config: BASE_OPTIONS, expoRouter: false, deps },
      createElement("span", null, "ok"),
    ),
  );
  assert.equal(capturedOptions[0]?.expoRouter, false);

  // If RumErrorBoundary renders its fallback instead of children, ExpoRouterBridge does not mount,
  // proving ExpoRouterBridge sits inside RumErrorBoundary.
  const routerCalls: (Rum | undefined)[] = [];
  const blocked = renderToStaticMarkup(
    createElement(
      UniversalRumProviderBase,
      {
        config: BASE_OPTIONS,
        deps: {
          ...deps,
          RumErrorBoundary: BlockingBoundary,
          useExpoRouterRum: (r) => void routerCalls.push(r),
        },
      },
      createElement("span", null, "child"),
    ),
  );
  assert.equal(blocked, "<div>blocked</div>");
  assert.deepEqual(routerCalls, []);
});

test("web UniversalRumProvider inherits expoRouter: false from prebuilt createUniversalRum loader and warns on mismatch", async () => {
  const viewOpts: ({ readonly history?: boolean } | undefined)[] = [];
  const loaderNoRouter = createUniversalRumWebWith(
    { ...BASE_OPTIONS, expoRouter: false, web: { deferUntilFirstPaint: false } },
    {
      getDocument: () => ({ documentElement: { setAttribute: () => {} } }),
      afterFirstPaint: async () => {},
      importRum: async () =>
        fakeWebRumImport({
          onViews: (o) => void viewOpts.push(o),
        }),
    },
  );
  await loaderNoRouter();
  assert.deepEqual(viewOpts, [{ history: true }]);

  const routerCalls: (Rum | undefined)[] = [];
  const warnings: string[] = [];
  const deps: UniversalProviderDeps = {
    createLoader: () => async () => undefined,
    RumProvider,
    RumErrorBoundary,
    useExpoRouterRum: (r) => void routerCalls.push(r),
    warn: (msg) => void warnings.push(msg),
  };

  // Inherits expoRouter: false from prebuilt loader -> ExpoRouterBridge is NOT mounted, zero warnings.
  renderToStaticMarkup(
    createElement(
      UniversalRumProviderBase,
      { config: loaderNoRouter, deps },
      createElement("span", null, "ok"),
    ),
  );
  assert.deepEqual(routerCalls, []);
  assert.deepEqual(warnings, []);

  // Explicit conflicting expoRouter prop emits a warning.
  renderToStaticMarkup(
    createElement(
      UniversalRumProviderBase,
      { config: loaderNoRouter, expoRouter: true, deps },
      createElement("span", null, "ok"),
    ),
  );
  assert.equal(routerCalls.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /disagrees with prebuilt createUniversalRum/);
});

test("web UniversalRumProvider renders RumProvider, RumErrorBoundary, and optional Expo Router bridge", () => {
  const routerCalls: (Rum | undefined)[] = [];
  const deps: UniversalProviderDeps = {
    createLoader: () => async () => undefined,
    RumProvider,
    RumErrorBoundary,
    useExpoRouterRum: (rum) => {
      routerCalls.push(rum);
    },
  };

  const seenRum: (Rum | undefined)[] = [];
  const seenState: UniversalRumState[] = [];
  const onRender = (rum: Rum | undefined, state: UniversalRumState): void => {
    seenRum.push(rum);
    seenState.push(state);
  };

  // With config: starts loading with a buffering Rum handle and wires Expo Router hook.
  const html = renderToStaticMarkup(
    createElement(
      UniversalRumProviderBase,
      { config: BASE_OPTIONS, deps },
      createElement(WebProbe, { onRender }),
    ),
  );
  assert.equal(html, "<span>ok</span>");
  assert.equal(seenState[0]?.status, "loading");
  assert.equal(seenState[0]?.handle, undefined);
  assert.ok(seenRum[0] !== undefined && seenRum[0] !== darkRum);
  assert.deepEqual(routerCalls, [undefined]);

  // With expoRouter: false and no config: ready with darkRum and router hook skipped.
  routerCalls.length = 0;
  seenRum.length = 0;
  seenState.length = 0;
  renderToStaticMarkup(
    createElement(
      UniversalRumProviderBase,
      { expoRouter: false, deps },
      createElement(WebProbe, { onRender }),
    ),
  );
  assert.deepEqual(routerCalls, []);
  assert.deepEqual(seenState, [{ status: "ready" }]);
  assert.equal(seenRum[0], darkRum);
});
