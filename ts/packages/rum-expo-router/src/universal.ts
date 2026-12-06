/**
 * Public TypeScript API contract for `@libo11y/rum-expo-router/universal`.
 * Bundlers resolve `"browser"` / `"default"` to `universal-web` and `"react-native"` to
 * `universal-native`; both modules verify exact conformance to this surface via `satisfies`.
 */
export {
  type BufferingRum,
  createBufferingRum,
  createUniversalRum,
  darkRum,
  type UniversalRumConsent,
  type UniversalRumConsentOptions,
  type UniversalRumHandle,
  type UniversalRumLoader,
  type UniversalRumNativeInstrumentationOptions,
  type UniversalRumNativeOptions,
  type UniversalRumOptions,
  type UniversalRumOriginMatcher,
  UniversalRumProvider,
  type UniversalRumProviderProps,
  type UniversalRumState,
  type UniversalRumStatus,
  type UniversalRumTelemetry,
  type UniversalRumWebCollectors,
  type UniversalRumWebOptions,
  useUniversalRum,
} from "./universal-web.ts";
