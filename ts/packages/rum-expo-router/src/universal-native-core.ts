/**
 * Pure testable native implementation for `@libo11y/rum-expo-router/universal`.
 * Calls `setupRumExpo` with `screens()`, `errors()`, and `taps({ accessibilityNames })` inside a
 * lazy, memoized, safe-mode loader. Has zero runtime imports of `react-native` or Expo modules so
 * it can be unit tested under Node and Bun.
 */
import type { RumCollector } from "@libo11y/rum";
import type {
  ReactNativeRumTelemetry,
  RumReactNativeSetupOptions,
  TapsOptions,
} from "@libo11y/rum-react-native";
import {
  createMemoizedSafeLoader,
  type UniversalRumHandle,
  type UniversalRumLoader,
  type UniversalRumOptions,
  type WarnLogger,
} from "./universal-shared.ts";

/** Injectable dependencies for testing universal-native without React Native or Expo modules. */
export interface UniversalNativeDeps {
  readonly setupRumExpo: (options?: RumReactNativeSetupOptions) => Promise<ReactNativeRumTelemetry>;
  readonly screens: () => RumCollector;
  readonly errors: () => RumCollector;
  readonly taps: (opts?: TapsOptions) => RumCollector;
  readonly warn?: WarnLogger | undefined;
}

/** Creates the native universal RUM loader over injectable dependencies. */
export function createUniversalRumNativeWith(
  options: UniversalRumOptions,
  deps: UniversalNativeDeps,
): UniversalRumLoader {
  return createMemoizedSafeLoader(
    async (): Promise<UniversalRumHandle | undefined> => {
      const accessibilityNames = options.native?.accessibilityNames ?? true;
      const collectors = options.native?.collectors ?? [
        deps.screens(),
        deps.errors(),
        deps.taps({ accessibilityNames }),
      ];

      const propagateTo = options.native?.instrumentations?.propagateTo ?? options.propagateTo;
      const instrumentations =
        options.native?.instrumentations !== undefined || propagateTo !== undefined
          ? {
              ...options.native?.instrumentations,
              ...(propagateTo === undefined ? {} : { propagateTo }),
            }
          : undefined;
      const clientToken = options.native?.clientToken ?? options.clientToken;
      const consent =
        options.consent?.initial === undefined ? undefined : { initial: options.consent.initial };

      const setupOptions: RumReactNativeSetupOptions = {
        serviceName: options.serviceName,
        environment: options.environment,
        ...(options.serviceVersion === undefined ? {} : { serviceVersion: options.serviceVersion }),
        endpoint: options.endpoint,
        ...(consent === undefined ? {} : { consent }),
        ...(options.native?.headers === undefined ? {} : { headers: options.native.headers }),
        ...(options.native?.resourceAttributes === undefined
          ? {}
          : { resourceAttributes: options.native.resourceAttributes }),
        ...(instrumentations === undefined ? {} : { instrumentations }),
        rum: {
          ...options.native?.rum,
          ...(options.native?.initialViewName === undefined
            ? {}
            : { initialViewName: options.native.initialViewName }),
          ...(options.sessionSampleRate === undefined
            ? {}
            : { sessionSampleRate: options.sessionSampleRate }),
          ...(clientToken === undefined ? {} : { clientToken }),
          collectors,
        },
      };

      const telemetry = await deps.setupRumExpo(setupOptions);
      return { rum: telemetry.rum, consent: telemetry.consent, telemetry };
    },
    {
      expoRouter: options.expoRouter,
      onReady: options.onReady,
      onError: options.onError,
      warn: deps.warn,
    },
  );
}
