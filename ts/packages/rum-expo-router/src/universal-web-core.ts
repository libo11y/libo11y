/**
 * Pure testable web implementation for `@libo11y/rum-expo-router/universal`.
 * Guards SSR (`typeof document === "undefined"`), waits for first paint (`requestAnimationFrame` +
 * `setTimeout(0)`) unless disabled, dynamically imports `@libo11y/rum` so the RUM + OTel SDK
 * splits into an async chunk, applies `data-o11y-mask` on `document.documentElement` when
 * `web.maskRoot === true`, and wraps `setupRum` in safe mode.
 */
import type { RumSetupOptions, RumTelemetry } from "@libo11y/rum";
import {
  createMemoizedSafeLoader,
  type UniversalRumHandle,
  type UniversalRumLoader,
  type UniversalRumOptions,
  type UniversalRumWebCollectors,
  type WarnLogger,
} from "./universal-shared.ts";

/** The slice of `@libo11y/rum` dynamically imported by the web universal entry. */
export interface UniversalWebRumImport extends UniversalRumWebCollectors {
  readonly setupRum: (options?: RumSetupOptions) => Promise<RumTelemetry>;
}

/** The slice of `document` touched by the web universal entry. */
export interface DocumentLike {
  readonly documentElement?: {
    setAttribute(name: string, value: string): void;
  } | null;
}

/** Injectable dependencies for testing universal-web without DOM globals or dynamic imports. */
export interface UniversalWebDeps {
  readonly getDocument: () => DocumentLike | undefined;
  readonly afterFirstPaint: () => Promise<void>;
  readonly importRum: () => Promise<UniversalWebRumImport>;
  readonly warn?: WarnLogger | undefined;
}

/** Resolves after the next animation frame and macrotask turn (`rAF` + `setTimeout(0)`). */
export function afterFirstPaint(timers?: {
  readonly requestAnimationFrame?: ((cb: () => void) => unknown) | undefined;
  readonly setTimeout?: ((cb: () => void, ms: number) => unknown) | undefined;
}): Promise<void> {
  const raf =
    timers !== undefined
      ? timers.requestAnimationFrame
      : typeof globalThis.requestAnimationFrame === "function"
        ? globalThis.requestAnimationFrame
        : undefined;
  const setTimer =
    timers !== undefined
      ? timers.setTimeout
      : typeof globalThis.setTimeout === "function"
        ? globalThis.setTimeout
        : undefined;
  return new Promise((resolve) => {
    const finish = (): void => {
      if (setTimer !== undefined) {
        setTimer(resolve, 0);
      } else {
        resolve();
      }
    };
    if (raf !== undefined) {
      raf(finish);
    } else {
      finish();
    }
  });
}

/** Creates the web universal RUM loader over injectable dependencies. */
export function createUniversalRumWebWith(
  options: UniversalRumOptions,
  deps: UniversalWebDeps,
): UniversalRumLoader {
  return createMemoizedSafeLoader(
    async (): Promise<UniversalRumHandle | undefined> => {
      const doc = deps.getDocument();
      if (doc === undefined) return undefined;

      if (options.web?.maskRoot === true) {
        doc.documentElement?.setAttribute("data-o11y-mask", "");
      }

      if (options.web?.deferUntilFirstPaint !== false) {
        await deps.afterFirstPaint();
      }

      const rumMod = await deps.importRum();
      const collectors =
        typeof options.web?.collectors === "function"
          ? options.web.collectors(rumMod)
          : (options.web?.collectors ?? [
              rumMod.views({ history: options.expoRouter === false }),
              rumMod.actions(),
              rumMod.errors(),
              rumMod.vitals(),
              rumMod.resources(),
            ]);

      const propagateTo = options.web?.instrumentations?.propagateTo ?? options.propagateTo;
      const instrumentations =
        options.web?.instrumentations !== undefined || propagateTo !== undefined
          ? {
              ...options.web?.instrumentations,
              ...(propagateTo === undefined ? {} : { propagateTo }),
            }
          : undefined;
      const clientToken = options.web?.clientToken ?? options.clientToken;

      const setupOptions: RumSetupOptions = {
        serviceName: options.serviceName,
        environment: options.environment,
        ...(options.serviceVersion === undefined ? {} : { serviceVersion: options.serviceVersion }),
        endpoint: options.endpoint,
        ...(options.consent === undefined ? {} : { consent: options.consent }),
        ...(options.web?.headers === undefined ? {} : { headers: options.web.headers }),
        ...(options.web?.resourceAttributes === undefined
          ? {}
          : { resourceAttributes: options.web.resourceAttributes }),
        ...(instrumentations === undefined ? {} : { instrumentations }),
        rum: {
          ...options.web?.rum,
          ...(options.sessionSampleRate === undefined
            ? {}
            : { sessionSampleRate: options.sessionSampleRate }),
          ...(clientToken === undefined ? {} : { clientToken }),
          collectors,
        },
      };

      const telemetry = await rumMod.setupRum(setupOptions);
      return { rum: telemetry.rum, consent: telemetry.consent, telemetry };
    },
    {
      expoRouter: options.expoRouter,
      onReady: options.onReady,
      onError: options.onError,
      warn: deps.warn,
      skipMemoize: () => deps.getDocument() === undefined,
    },
  );
}
