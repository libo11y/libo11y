/**
 * The OTLP URL and transport options of each signal, delegated to @libo11y/core/internal's
 * resolveOtlpSignalConfig.
 */
import { type OtlpEnvProfile, resolveOtlpSignalConfig } from "@libo11y/core/internal";
import { OTLP_SIGNALS, type OtlpSignal } from "../contracts/otlp.ts";
import type { BrowserExportOptions } from "../options.ts";
import type { HttpTransportOptions, SignalTransportConfig } from "./http.ts";

/** The OTLP URL of each signal, or undefined when the signal has none and is off. */
export type SignalEndpoints = Readonly<Record<OtlpSignal, string | undefined>>;

/** Default browser OTLP profile: endpoint and protocol from env only, resolving relative URLs. */
export const WEB_ENV_PROFILE: OtlpEnvProfile = {
  envKeys: "endpoint-and-protocol",
  urlMode: "resolve-relative",
  timeoutParseMode: "strict-uint",
  defaultEndpoint: undefined,
  defaultCompression: "gzip",
  defaultProtocol: "http/json",
};

/** Full browser OTLP profile used when options.envTransportOptions is true. */
export const WEB_FULL_ENV_PROFILE: OtlpEnvProfile = {
  ...WEB_ENV_PROFILE,
  envKeys: "full",
};

/** Structural subset of export options consumed by resolveTransportOptions. */
export interface TransportOptionSource {
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly envTransportOptions?: boolean;
  readonly transport?: {
    readonly compression?: "gzip" | "none";
    readonly timeoutMillis?: number;
  };
}

/** Resolved HTTP transport options and effective lease timeout across active signals. */
export interface ResolvedTransportOptions {
  readonly transport: HttpTransportOptions;
  /** Effective request timeout for sizing delivery leases (max across active signals). */
  readonly leaseTimeoutMillis?: number;
}

function pageHref(): string | undefined {
  return (globalThis as { location?: { href?: string } }).location?.href;
}

/**
 * Resolves each signal's URL from the per-signal option, the endpoint option joined with
 * "v1/<signal>", env OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT, then env OTEL_EXPORTER_OTLP_ENDPOINT
 * joined the same way. Per-signal URLs are used as is. Joining adds a "/" when
 * the base lacks one. Relative URLs resolve against base (default globalThis.location?.href); a URL
 * that cannot be parsed makes that signal undefined and is reported through diag. env is skipped
 * when hermetic is true.
 */
export function resolveEndpoints(
  opts: BrowserExportOptions,
  hermetic: boolean,
  base: string | undefined = pageHref(),
): SignalEndpoints {
  const signalOpts = {
    endpoint: opts.endpoint,
    tracesEndpoint: opts.tracesEndpoint,
    metricsEndpoint: opts.metricsEndpoint,
    logsEndpoint: opts.logsEndpoint,
    hermetic,
    baseUrl: base,
  };
  const env = opts.env ?? {};
  const out = {} as Record<OtlpSignal, string | undefined>;
  for (const signal of OTLP_SIGNALS) {
    out[signal] = resolveOtlpSignalConfig(signal, signalOpts, env, WEB_ENV_PROFILE).url;
  }
  return out;
}

function withoutEndpointEnv(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> {
  return {
    ...env,
    OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: undefined,
  };
}

/**
 * Resolves HTTP transport options for browser, extension, and React Native setups.
 * When options.envTransportOptions is true and hermetic is false, resolves headers, compression,
 * and timeoutMillis independently per signal via resolveOtlpSignalConfig so per-signal env vars
 * never leak across signals, and reports the maximum active signal timeout for delivery leases.
 */
export function resolveTransportOptions(
  options: TransportOptionSource,
  endpoints: SignalEndpoints,
  hermetic: boolean,
): ResolvedTransportOptions {
  const t = options.transport ?? {};
  if (options.envTransportOptions === true && !hermetic) {
    const env = withoutEndpointEnv(options.env ?? {});
    const signalOptions = {} as Record<OtlpSignal, SignalTransportConfig>;
    let maxActiveTimeout: number | undefined;
    let maxAnyTimeout: number | undefined;
    for (const signal of OTLP_SIGNALS) {
      const resolved = resolveOtlpSignalConfig(
        signal,
        {
          headers: options.headers,
          compression: t.compression,
          timeoutMillis: t.timeoutMillis,
          hermetic,
        },
        env,
        WEB_FULL_ENV_PROFILE,
      );
      signalOptions[signal] = {
        headers: resolved.headers,
        compression: resolved.compression,
        timeoutMillis: resolved.timeoutMillis,
      };
      maxAnyTimeout =
        maxAnyTimeout === undefined
          ? resolved.timeoutMillis
          : Math.max(maxAnyTimeout, resolved.timeoutMillis);
      if (endpoints[signal] !== undefined) {
        maxActiveTimeout =
          maxActiveTimeout === undefined
            ? resolved.timeoutMillis
            : Math.max(maxActiveTimeout, resolved.timeoutMillis);
      }
    }
    const leaseTimeoutMillis = maxActiveTimeout ?? maxAnyTimeout;
    return {
      transport: { endpoints, signalOptions },
      ...(leaseTimeoutMillis === undefined ? {} : { leaseTimeoutMillis }),
    };
  }
  return {
    transport: {
      endpoints,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(t.compression === undefined ? {} : { compression: t.compression }),
      ...(t.timeoutMillis === undefined ? {} : { timeoutMillis: t.timeoutMillis }),
    },
    ...(t.timeoutMillis === undefined ? {} : { leaseTimeoutMillis: t.timeoutMillis }),
  };
}

/**
 * Resolves the metric exporter temporality preference when envTransportOptions is enabled.
 * Returns undefined when envTransportOptions is falsy (preserving the default cumulative behavior).
 */
export function resolveMetricTemporality(
  options: Pick<TransportOptionSource, "envTransportOptions">,
  hermetic: boolean,
  env: Readonly<Record<string, string | undefined>>,
): "cumulative" | "delta" | undefined {
  if (options.envTransportOptions !== true) return undefined;
  const resolved = resolveOtlpSignalConfig(
    "metrics",
    { hermetic },
    {
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE:
        env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE,
    },
    WEB_FULL_ENV_PROFILE,
  );
  return resolved.temporalityPreference === "delta" ? "delta" : "cumulative";
}
