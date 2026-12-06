/**
 * The OTLP URL of each signal, delegated to @libo11y/core/internal's resolveOtlpSignalConfig.
 */
import { type OtlpEnvProfile, resolveOtlpSignalConfig } from "@libo11y/core/internal";
import { OTLP_SIGNALS, type OtlpSignal } from "../contracts/otlp.ts";
import type { BrowserExportOptions } from "../options.ts";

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
