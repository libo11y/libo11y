import { createUniversalRum } from "@libo11y/rum-expo-router/universal";

function hasNativeModule(): boolean {
  const raw = (globalThis as { expo?: { modules?: { Libo11yNative?: { abi?: () => unknown } } } }).expo
    ?.modules?.Libo11yNative;
  try {
    return typeof raw === "object" && raw !== null && typeof raw.abi === "function" && raw.abi() === 1;
  } catch {
    return false;
  }
}

/**
 * The fixture's universal telemetry loader. On native Metro resolves `@libo11y/rum-expo-router/universal`
 * to universal-native (`setupRumExpo` + screens/errors/taps); on web Metro resolves it to universal-web
 * and splits `@libo11y/rum` into an async chunk loaded after first paint.
 * EXPO_PUBLIC_O11Y_ENDPOINT points it at a gateway; tests replace fetch.
 * fixture.native_module says whether the app binary has the libo11y native module, for the iOS
 * build check (scripts/rn-ios.sh).
 */
export const loadTelemetry = createUniversalRum({
  serviceName: "libo11y-fixture",
  environment: "test",
  endpoint: process.env.EXPO_PUBLIC_O11Y_ENDPOINT ?? "https://gateway.invalid/_o11y",
  consent: { initial: "granted" },
  propagateTo: ["https://api.fixture.test"],
  web: {
    maskRoot: true,
    clientToken: "pub-fixture",
  },
  native: {
    clientToken: "pub-fixture",
    resourceAttributes: { "fixture.native_module": hasNativeModule() ? "present" : "absent" },
  },
});
