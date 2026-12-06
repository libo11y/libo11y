import { UniversalRumProvider } from "@libo11y/rum-expo-router/universal";
import { Stack } from "expo-router";
import { createElement, type ReactElement } from "react";
import { loadTelemetry } from "../telemetry";

/**
 * The root layout: wraps the Expo Router stack in UniversalRumProvider, which renders
 * RumTouchBoundary, RumProvider, RumErrorBoundary, and useExpoRouterRum on native and defers
 * dynamic `@libo11y/rum` loading after first paint on web.
 */
export default function RootLayout(): ReactElement {
  return createElement(UniversalRumProvider, { config: loadTelemetry, fallback: null }, createElement(Stack));
}
