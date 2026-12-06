/**
 * Browser / web entry for `@libo11y/rum-expo-router/universal` (`browser` and `default` export
 * conditions). Dynamically imports `@libo11y/rum` after first paint so the RUM + OpenTelemetry SDK
 * splits into an async chunk outside the initial bundle. Uses `React.createElement` (plain `.ts`).
 */
import { RumErrorBoundary, RumProvider } from "@libo11y/rum-react";
import { createElement, type ReactNode } from "react";
import { useExpoRouterRum } from "./hook.ts";
import {
  type BufferingRum,
  createBufferingRum,
  darkRum,
  type UniversalProviderDeps,
  type UniversalRumConsent,
  type UniversalRumConsentOptions,
  type UniversalRumHandle,
  type UniversalRumLoader,
  type UniversalRumModule,
  type UniversalRumNativeInstrumentationOptions,
  type UniversalRumNativeOptions,
  type UniversalRumOptions,
  type UniversalRumOriginMatcher,
  UniversalRumProviderBase,
  type UniversalRumProviderProps,
  type UniversalRumState,
  type UniversalRumStatus,
  type UniversalRumTelemetry,
  type UniversalRumWebCollectors,
  type UniversalRumWebOptions,
  useUniversalRum,
} from "./universal-shared.ts";
import { afterFirstPaint, createUniversalRumWebWith } from "./universal-web-core.ts";

export type {
  BufferingRum,
  UniversalRumConsent,
  UniversalRumConsentOptions,
  UniversalRumHandle,
  UniversalRumLoader,
  UniversalRumNativeInstrumentationOptions,
  UniversalRumNativeOptions,
  UniversalRumOptions,
  UniversalRumOriginMatcher,
  UniversalRumProviderProps,
  UniversalRumState,
  UniversalRumStatus,
  UniversalRumTelemetry,
  UniversalRumWebCollectors,
  UniversalRumWebOptions,
};
export { createBufferingRum, darkRum, useUniversalRum };

/**
 * Creates a lazy, memoized, safe-mode RUM loader for web. Guards SSR (`typeof document === "undefined"`),
 * waits for first paint unless `web.deferUntilFirstPaint === false`, dynamically imports `@libo11y/rum`,
 * applies `data-o11y-mask` on `document.documentElement` when `web.maskRoot === true`, and resolves to
 * `undefined` after logging one warning if setup fails.
 */
export function createUniversalRum(options: UniversalRumOptions): UniversalRumLoader {
  return createUniversalRumWebWith(options, {
    getDocument: () => (typeof document === "undefined" ? undefined : document),
    afterFirstPaint: () => afterFirstPaint(),
    importRum: () => import("@libo11y/rum"),
  });
}

const WEB_PROVIDER_DEPS: UniversalProviderDeps = {
  createLoader: createUniversalRum,
  RumProvider,
  RumErrorBoundary,
  useExpoRouterRum,
};

/**
 * Universal RUM provider for Expo Router apps on web: defers RUM initialization until after first
 * paint, buffers early errors with consent-safe replay, and wraps children in `RumProvider`,
 * `RumErrorBoundary`, and `useExpoRouterRum`.
 */
export function UniversalRumProvider(props: UniversalRumProviderProps): ReactNode {
  return createElement(UniversalRumProviderBase, Object.assign({}, props, { deps: WEB_PROVIDER_DEPS }));
}

const _contract = {
  createUniversalRum,
  createBufferingRum,
  darkRum,
  UniversalRumProvider,
  useUniversalRum,
} satisfies UniversalRumModule;
void _contract;
