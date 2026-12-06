/**
 * Shared types, safe-mode loader helpers, dark/buffering RUM handles, and provider wiring for
 * `@libo11y/rum-expo-router/universal`. Keeps zero runtime imports of browser, React Native, or
 * Expo Router packages so both universal-web.ts and universal-native.ts can share it cleanly.
 */
import type {
  ActionsOptions,
  AddErrorOptions,
  ErrorsOptions,
  ResourcesOptions,
  Rum,
  RumCollector,
  RumSetupOptions,
  RumTelemetry,
  ViewsOptions,
} from "@libo11y/rum";
import {
  type ComponentType,
  type Context,
  createContext,
  createElement,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

/** The application's handle on consent (identical to `@libo11y/web`'s Consent). */
export type UniversalRumConsent = RumTelemetry["consent"];

/** Consent options accepted by universal setup (identical to `@libo11y/web`'s ConsentOptions). */
export type UniversalRumConsentOptions = NonNullable<RumSetupOptions["consent"]>;

/** The core Telemetry handle exposed alongside rum and consent. */
export type UniversalRumTelemetry = Omit<RumTelemetry, "rum" | "consent">;

/** An origin or URL matcher for trace propagation or ignore lists. */
export type UniversalRumOriginMatcher = string | RegExp;

/** The live universal RUM handle returned once setup completes. */
export interface UniversalRumHandle {
  /** The RUM handle for views, actions, errors, and user identification. */
  readonly rum: Rum;
  /** The consent gate controlling recording and export. */
  readonly consent: UniversalRumConsent;
  /** The underlying Telemetry handle for tracers, meters, loggers, flush, and shutdown. */
  readonly telemetry: UniversalRumTelemetry;
}

/** Lazy, memoized loader returned by createUniversalRum. Calling it starts setup at most once. */
export type UniversalRumLoader = () => Promise<UniversalRumHandle | undefined>;

/** Lifecycle status exposed by useUniversalRum. */
export type UniversalRumStatus = "loading" | "ready";

/** State returned by useUniversalRum. */
export interface UniversalRumState {
  readonly status: UniversalRumStatus;
  readonly handle?: UniversalRumHandle;
}

/**
 * The collector constructors of `@libo11y/rum` passed to a web `collectors` factory so callers can
 * customize web collectors without statically importing `@libo11y/rum` into the initial bundle.
 */
export interface UniversalRumWebCollectors {
  readonly views: (opts?: ViewsOptions) => RumCollector;
  readonly actions: (opts?: ActionsOptions) => RumCollector;
  readonly errors: (opts?: ErrorsOptions) => RumCollector;
  readonly vitals: () => RumCollector;
  readonly resources: (opts?: ResourcesOptions) => RumCollector;
  readonly longAnimationFrames: () => RumCollector;
}

/** Web-specific options for `@libo11y/rum-expo-router/universal`. */
export interface UniversalRumWebOptions {
  /**
   * Sets the `data-o11y-mask` attribute on `document.documentElement` before setupRum starts,
   * masking DOM text and inputs by default. Default false.
   */
  readonly maskRoot?: boolean;
  /**
   * Waits until after the first paint (`requestAnimationFrame` + `setTimeout(0)`) before
   * dynamically importing `@libo11y/rum` and calling `setupRum`. Default true.
   */
  readonly deferUntilFirstPaint?: boolean;
  /** Public client token for the RUM gateway on web. Overrides top-level clientToken. */
  readonly clientToken?: string;
  /**
   * Collectors to run on web, or a factory invoked with the lazily imported `@libo11y/rum`
   * collector constructors. Default: `[views(), actions(), errors(), vitals(), resources()]`.
   */
  readonly collectors?:
    | readonly RumCollector[]
    | ((collectors: UniversalRumWebCollectors) => readonly RumCollector[]);
  /** Browser HTTP and document-load instrumentation options forwarded to `setupRum`. */
  readonly instrumentations?: RumSetupOptions["instrumentations"];
  /** Additional `setupRum` `rum` options beyond collectors, sessionSampleRate, and clientToken. */
  readonly rum?: Omit<
    NonNullable<RumSetupOptions["rum"]>,
    "collectors" | "sessionSampleRate" | "clientToken"
  >;
  /** Extra headers for OTLP export requests on web. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Extra resource attributes merged into the web resource. */
  readonly resourceAttributes?: Readonly<Record<string, string | number | boolean>>;
}

/** React Native HTTP instrumentation options forwarded to `setupRumExpo`. */
export interface UniversalRumNativeInstrumentationOptions {
  readonly fetch?: boolean;
  readonly xhr?: boolean;
  readonly propagateTo?: readonly UniversalRumOriginMatcher[];
  readonly ignoreUrls?: readonly UniversalRumOriginMatcher[];
}

/** Native-specific options for `@libo11y/rum-expo-router/universal`. */
export interface UniversalRumNativeOptions {
  /** Public client token for the RUM gateway on native. Overrides top-level clientToken. */
  readonly clientToken?: string;
  /**
   * Names taps from the tapped element's aria-label or accessibilityLabel when no o11yName or
   * RumName names them. Default true (matching `@libo11y/rum-react-native` `taps()`). Set false
   * when accessibility labels may contain user data.
   */
  readonly accessibilityNames?: boolean;
  /** Collectors to run on native. Default: `[screens(), errors(), taps({ accessibilityNames })]`. */
  readonly collectors?: readonly RumCollector[];
  /** React Native HTTP instrumentation options forwarded to `setupRumExpo`. */
  readonly instrumentations?: UniversalRumNativeInstrumentationOptions;
  /** Initial view name until Expo Router names the launch screen. */
  readonly initialViewName?: string;
  /** Additional `setupRumExpo` `rum` options beyond collectors, sessionSampleRate, and clientToken. */
  readonly rum?: Omit<
    NonNullable<RumSetupOptions["rum"]>,
    "collectors" | "sessionSampleRate" | "clientToken" | "viewName"
  >;
  /** Extra headers for OTLP export requests on native. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Extra resource attributes merged into the Expo resource. */
  readonly resourceAttributes?: Readonly<Record<string, string | number | boolean>>;
}

/** Shared and platform-specific configuration for `@libo11y/rum-expo-router/universal`. */
export interface UniversalRumOptions {
  /** Logical service name (`service.name`). */
  readonly serviceName: string;
  /** Deployment environment (`deployment.environment.name`). */
  readonly environment: string;
  /** Application version (`service.version`). */
  readonly serviceVersion?: string;
  /** OTLP/HTTP base URL for RUM export (for example, `"/_o11y"` on web or an absolute URL on native). */
  readonly endpoint: string;
  /** Optional public client token for the RUM gateway; overridden by platform-specific clientToken. */
  readonly clientToken?: string;
  /** Cross-origin destinations that receive W3C trace context on HTTP requests. */
  readonly propagateTo?: readonly UniversalRumOriginMatcher[];
  /** Consent configuration. Default: pending until `handle.consent.grant()`. */
  readonly consent?: UniversalRumConsentOptions;
  /** Share of sessions sampled from the start, 0 to 1. */
  readonly sessionSampleRate?: number;
  /** Maximum early errors buffered before RUM finishes loading. Default 20. */
  readonly maxBufferedErrors?: number;
  /** Whether UniversalRumProvider calls useExpoRouterRum automatically. Default true. */
  readonly expoRouter?: boolean;
  /** Called once when setup completes with the live handle. */
  readonly onReady?: (handle: UniversalRumHandle) => void;
  /** Called if setup fails in safe mode. */
  readonly onError?: (error: unknown) => void;
  /** Web-only options. Ignored on native. */
  readonly web?: UniversalRumWebOptions;
  /** Native-only options. Ignored on web. */
  readonly native?: UniversalRumNativeOptions;
}

/** Props of UniversalRumProvider. */
export interface UniversalRumProviderProps {
  /**
   * Configuration for universal RUM setup, or a memoized loader from `createUniversalRum`.
   * Configuration is captured when `config` first becomes defined; prop object updates while
   * `config` remains defined are ignored. Removing `config` (`undefined`) shuts down any active
   * telemetry handle, and supplying a `config` later starts a fresh setup. When omitted, telemetry
   * remains disabled and children render with `darkRum`.
   */
  readonly config?: UniversalRumOptions | UniversalRumLoader;
  /** Rendered by RumErrorBoundary when a descendant throws during render. */
  readonly fallback?: ReactNode | ((error: unknown) => ReactNode);
  /** Called once when setup resolves with the live handle. */
  readonly onReady?: (handle: UniversalRumHandle) => void;
  /** Called if setup fails in safe mode. */
  readonly onError?: (error: unknown) => void;
  /** Maximum early errors buffered before RUM loads. Overrides `config.maxBufferedErrors`. Default 20. */
  readonly maxBufferedErrors?: number;
  /** Whether to run `useExpoRouterRum` automatically. Overrides `config.expoRouter`. Default true. */
  readonly expoRouter?: boolean;
  /** Forwarded to `useExpoRouterRum` when Expo Router tracking is enabled. */
  readonly viewRendered?: "navigation" | "screen";
  readonly children?: ReactNode;
}

/** A Rum handle that buffers early `addError` calls up to a bound and replays them on `attach`. */
export interface BufferingRum extends Rum {
  /**
   * Attaches the live RUM handle, replaying buffered errors through `target.addError` (preserving
   * RUM's consent gate) and forwarding all subsequent calls. Idempotent after the first call.
   */
  attach(target: Rum): void;
  /** Drops all buffered errors and routes future calls to `darkRum`. */
  discard(): void;
  /** Number of errors currently waiting in the buffer. */
  pendingErrors(): number;
}

/** Internal module shape checked by both universal-web.ts and universal-native.ts via `satisfies`. */
export interface UniversalRumModule {
  readonly createUniversalRum: (options: UniversalRumOptions) => UniversalRumLoader;
  readonly createBufferingRum: (maxErrors?: number) => BufferingRum;
  readonly darkRum: Rum;
  readonly UniversalRumProvider: (props: UniversalRumProviderProps) => ReactNode;
  readonly useUniversalRum: () => UniversalRumState;
}

/** A safe no-op Rum handle used when telemetry is disabled, unavailable, or in SSR. */
export const darkRum: Rum = Object.freeze({
  sessionId: (): undefined => undefined,
  identify: (): void => {},
  onRequestStart: (): (() => void) => () => {},
  startView: (): void => {},
  setViewName: (): void => {},
  viewRendered: (): void => {},
  addAction: (): void => {},
  addError: (): void => {},
});

interface BufferedError {
  readonly error: unknown;
  readonly opts: AddErrorOptions | undefined;
}

const DEFAULT_MAX_BUFFERED_ERRORS = 20;

/**
 * Creates a bounded Rum handle that buffers early `addError` calls until `attach(target)` is
 * called. Buffered errors are replayed strictly through `target.addError`, so `@libo11y/rum`'s
 * consent gate (`on()`) still decides whether each error is recorded.
 */
export function createBufferingRum(maxErrors: number = DEFAULT_MAX_BUFFERED_ERRORS): BufferingRum {
  const limit = Number.isFinite(maxErrors) && maxErrors > 0 ? Math.floor(maxErrors) : 0;
  const buffered: BufferedError[] = [];
  let target: Rum | undefined;
  let discarded = false;

  return {
    sessionId: (): string | undefined => target?.sessionId(),
    identify: (userId: string | undefined): void => {
      target?.identify(userId);
    },
    onRequestStart: (hook) => (target === undefined ? () => {} : target.onRequestStart(hook)),
    startView: (opts) => {
      target?.startView(opts);
    },
    setViewName: (name) => {
      target?.setViewName(name);
    },
    viewRendered: () => {
      target?.viewRendered();
    },
    addAction: (name) => {
      target?.addAction(name);
    },
    addError: (error, opts) => {
      if (target !== undefined) {
        target.addError(error, opts);
        return;
      }
      if (!discarded && buffered.length < limit) {
        buffered.push({ error, opts });
      }
    },
    attach: (next: Rum): void => {
      if (target !== undefined || discarded) return;
      target = next;
      const queued = buffered.splice(0);
      for (const entry of queued) {
        try {
          next.addError(entry.error, entry.opts);
        } catch {
          // Safe mode: never let a replayed error interrupt startup.
        }
      }
    },
    discard: (): void => {
      if (discarded) return;
      discarded = true;
      buffered.length = 0;
      if (target === undefined) target = darkRum;
    },
    pendingErrors: (): number => buffered.length,
  };
}

const DEFAULT_STATE: UniversalRumState = Object.freeze({ status: "loading" });

/** Context holding the nearest UniversalRumProvider's status and live handle. */
export const UniversalRumContext: Context<UniversalRumState> =
  createContext<UniversalRumState>(DEFAULT_STATE);

/** Returns `{ status: "loading" | "ready", handle? }` from the nearest UniversalRumProvider. */
export function useUniversalRum(): UniversalRumState {
  return useContext(UniversalRumContext);
}

/** Runs a callback inside safe-mode try/catch so user hooks never crash telemetry lifecycle. */
export function safeCall(fn: (() => void) | undefined): void {
  if (fn === undefined) return;
  try {
    fn();
  } catch {
    // Safe mode: ignore callback throws.
  }
}

/** Safe-mode warning logger. */
export type WarnLogger = (message: string, error: unknown) => void;

export const defaultWarn: WarnLogger = (message, error) => {
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(message, error);
  }
};

/**
 * Wraps a platform setup function in a lazy, memoized, safe-mode loader:
 * - Does no work until the returned function is invoked.
 * - Memoizes the setup promise so repeated calls share one setup attempt.
 * - Catches any sync or async failure, logs one warning, invokes `onError`, and resolves `undefined`.
 */
export function createMemoizedSafeLoader(
  run: () => Promise<UniversalRumHandle | undefined>,
  callbacks: {
    readonly onReady?: ((handle: UniversalRumHandle) => void) | undefined;
    readonly onError?: ((error: unknown) => void) | undefined;
    readonly warn?: WarnLogger | undefined;
    readonly skipMemoize?: (() => boolean) | undefined;
  },
): UniversalRumLoader {
  let pending: Promise<UniversalRumHandle | undefined> | undefined;
  const warn = callbacks.warn ?? defaultWarn;
  return (): Promise<UniversalRumHandle | undefined> => {
    if (callbacks.skipMemoize?.() === true) {
      return Promise.resolve(undefined);
    }
    if (pending !== undefined) return pending;
    pending = (async (): Promise<UniversalRumHandle | undefined> => {
      try {
        const handle = await run();
        if (handle !== undefined) {
          safeCall(() => callbacks.onReady?.(handle));
        }
        return handle;
      } catch (error) {
        safeCall(() => warn("o11y: rum: universal setup failed; telemetry disabled", error));
        safeCall(() => callbacks.onError?.(error));
        return undefined;
      }
    })();
    return pending;
  };
}

/** Internal provider dependencies supplied by universal-web.ts and universal-native.ts. */
export interface UniversalProviderDeps {
  readonly createLoader: (options: UniversalRumOptions) => UniversalRumLoader;
  readonly RumProvider: ComponentType<{ readonly rum: Rum; readonly children?: ReactNode }>;
  readonly RumErrorBoundary: ComponentType<{
    readonly rum?: Rum;
    readonly fallback?: ReactNode | ((error: unknown) => ReactNode);
    readonly children?: ReactNode;
  }>;
  readonly TouchBoundary?: ComponentType<{ readonly children?: ReactNode }>;
  readonly useExpoRouterRum: (
    rum: Rum | undefined,
    options?: { readonly viewRendered?: "navigation" | "screen" },
  ) => void;
}

/** Top-level bridge so `useExpoRouterRum` is only mounted when `expoRouter` is enabled. */
function ExpoRouterBridge(props: {
  readonly useExpoRouterRum: UniversalProviderDeps["useExpoRouterRum"];
  readonly rum: Rum | undefined;
  readonly viewRendered: "navigation" | "screen" | undefined;
}): ReactNode {
  props.useExpoRouterRum(
    props.rum,
    props.viewRendered === undefined ? {} : { viewRendered: props.viewRendered },
  );
  return null;
}

/** Internal mutable refs held by UniversalRumProviderBase across renders and effects. */
export interface ProviderLifecycleRefs {
  buffer: BufferingRum | undefined;
  loader: UniversalRumLoader | undefined;
  activeLoader: UniversalRumLoader | undefined;
  handle: UniversalRumHandle | undefined;
  notifiedReady: boolean;
}

/**
 * Starts or tears down the universal RUM load for one effect cycle of UniversalRumProviderBase.
 * Exported internally for deterministic lifecycle unit testing under Node and Bun.
 */
export function runProviderEffect(params: {
  readonly hasConfig: boolean;
  readonly refs: ProviderLifecycleRefs;
  readonly setState: (update: UniversalRumState | ((prev: UniversalRumState) => UniversalRumState)) => void;
  readonly onReady: () => ((handle: UniversalRumHandle) => void) | undefined;
  readonly onError: () => ((error: unknown) => void) | undefined;
}): (() => void) | undefined {
  const { hasConfig, refs, setState, onReady, onError } = params;
  const loader = hasConfig ? refs.loader : undefined;
  const buffer = refs.buffer;

  if (loader === undefined) {
    refs.activeLoader = undefined;
    refs.loader = undefined;
    refs.notifiedReady = false;
    if (refs.handle !== undefined) {
      const prev = refs.handle;
      refs.handle = undefined;
      void Promise.resolve(prev.telemetry.shutdown()).catch(() => {});
    }
    buffer?.discard();
    refs.buffer = undefined;
    setState((prev) => (prev.status === "ready" && prev.handle === undefined ? prev : { status: "ready" }));
    return undefined;
  }

  setState((prev) => (prev.status === "loading" && prev.handle === undefined ? prev : { status: "loading" }));
  refs.activeLoader = loader;
  let cancelled = false;

  void Promise.resolve()
    .then(() => loader())
    .then(
      (handle) => {
        if (cancelled) {
          if (refs.activeLoader !== loader) {
            buffer?.discard();
            if (handle !== undefined) {
              void Promise.resolve(handle.telemetry.shutdown()).catch(() => {});
            }
          }
          return;
        }
        if (handle !== undefined) {
          refs.handle = handle;
          buffer?.attach(handle.rum);
          setState({ status: "ready", handle });
          if (!refs.notifiedReady) {
            refs.notifiedReady = true;
            safeCall(() => onReady()?.(handle));
          }
          return;
        }
        buffer?.discard();
        setState({ status: "ready" });
      },
      (error: unknown) => {
        buffer?.discard();
        safeCall(() => onError()?.(error));
        if (!cancelled) {
          setState({ status: "ready" });
        }
      },
    );

  return () => {
    cancelled = true;
    if (refs.activeLoader === loader) {
      refs.activeLoader = undefined;
    }
    if (refs.handle !== undefined) {
      const prev = refs.handle;
      refs.handle = undefined;
      void Promise.resolve(prev.telemetry.shutdown()).catch(() => {});
    }
  };
}

/** Shared top-level provider component parameterized by platform dependencies. */
export function UniversalRumProviderBase(
  props: UniversalRumProviderProps & { readonly deps: UniversalProviderDeps },
): ReactNode {
  const { deps } = props;
  const hasConfig = props.config !== undefined;
  const configOptions = typeof props.config === "object" ? props.config : undefined;
  const maxErrors =
    props.maxBufferedErrors ?? configOptions?.maxBufferedErrors ?? DEFAULT_MAX_BUFFERED_ERRORS;
  const enableRouter = props.expoRouter ?? configOptions?.expoRouter ?? true;

  const refs = useRef<ProviderLifecycleRefs>({
    buffer: undefined,
    loader: undefined,
    activeLoader: undefined,
    handle: undefined,
    notifiedReady: false,
  });
  const onReadyRef = useRef(props.onReady);
  onReadyRef.current = props.onReady;
  const onErrorRef = useRef(props.onError);
  onErrorRef.current = props.onError;

  if (!hasConfig) {
    refs.current.loader = undefined;
    refs.current.notifiedReady = false;
  } else {
    if (refs.current.buffer === undefined) {
      refs.current.buffer = createBufferingRum(maxErrors);
    }
    if (refs.current.loader === undefined) {
      if (typeof props.config === "function") {
        refs.current.loader = props.config;
      } else if (configOptions !== undefined) {
        const mergedOptions: UniversalRumOptions = Object.assign({}, configOptions, {
          expoRouter: enableRouter,
          onError: (err: unknown): void => {
            safeCall(() => configOptions.onError?.(err));
            safeCall(() => onErrorRef.current?.(err));
          },
        });
        refs.current.loader = deps.createLoader(mergedOptions);
      }
    }
  }

  const [state, setState] = useState<UniversalRumState>(() =>
    hasConfig ? { status: "loading" } : { status: "ready" },
  );

  useEffect(
    () =>
      runProviderEffect({
        hasConfig,
        refs: refs.current,
        setState,
        onReady: () => onReadyRef.current,
        onError: () => onErrorRef.current,
      }),
    [hasConfig],
  );

  const activeRum: Rum = state.handle?.rum ?? (hasConfig ? (refs.current.buffer ?? darkRum) : darkRum);

  const boundaryProps =
    props.fallback === undefined ? { rum: activeRum } : { rum: activeRum, fallback: props.fallback };

  const inner = createElement(
    deps.RumProvider,
    { rum: activeRum },
    createElement(
      deps.RumErrorBoundary,
      boundaryProps,
      enableRouter
        ? createElement(ExpoRouterBridge, {
            useExpoRouterRum: deps.useExpoRouterRum,
            rum: state.handle?.rum,
            viewRendered: props.viewRendered,
          })
        : null,
      props.children,
    ),
  );

  const wrapped =
    deps.TouchBoundary === undefined
      ? createElement(Fragment, null, inner)
      : createElement(deps.TouchBoundary, null, inner);

  return createElement(UniversalRumContext.Provider, { value: state }, wrapped);
}
