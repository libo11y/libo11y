/**
 * React Native / Expo entry for `@libo11y/rum-expo-router/universal` (`react-native` export
 * condition). Wraps `setupRumExpo` with `screens()`, `errors()`, and `taps()`, and renders
 * `RumTouchBoundary`, `RumProvider`, `RumErrorBoundary`, and `useExpoRouterRum` using
 * `React.createElement` (plain `.ts`).
 */
import { RumErrorBoundary, RumProvider } from "@libo11y/rum-react";
import { errors, RumTouchBoundary, screens, taps } from "@libo11y/rum-react-native";
import { setupRumExpo } from "@libo11y/rum-react-native/expo";
import { createElement, type ReactNode } from "react";
import { useExpoRouterRum } from "./hook.ts";
import { createUniversalRumNativeWith } from "./universal-native-core.ts";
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
 * Creates a lazy, memoized, safe-mode RUM loader for React Native / Expo. Calls `setupRumExpo`
 * with `screens()`, `errors()`, and `taps({ accessibilityNames })` (defaulting `accessibilityNames`
 * to `true` unless `native.accessibilityNames === false`) and resolves to `undefined` after logging
 * one warning if setup fails.
 */
export function createUniversalRum(options: UniversalRumOptions): UniversalRumLoader {
  return createUniversalRumNativeWith(options, {
    setupRumExpo,
    screens,
    errors,
    taps,
  });
}

const NATIVE_PROVIDER_DEPS: UniversalProviderDeps = {
  createLoader: createUniversalRum,
  RumProvider,
  RumErrorBoundary,
  TouchBoundary: RumTouchBoundary,
  useExpoRouterRum,
};

/**
 * Universal RUM provider for Expo Router apps on native: initializes `setupRumExpo` in safe mode,
 * buffers early errors with consent-safe replay, and wraps children in `RumTouchBoundary`,
 * `RumProvider`, `RumErrorBoundary`, and `useExpoRouterRum`.
 */
export function UniversalRumProvider(props: UniversalRumProviderProps): ReactNode {
  return createElement(UniversalRumProviderBase, Object.assign({}, props, { deps: NATIVE_PROVIDER_DEPS }));
}

const _contract = {
  createUniversalRum,
  createBufferingRum,
  darkRum,
  UniversalRumProvider,
  useUniversalRum,
} satisfies UniversalRumModule;
void _contract;
