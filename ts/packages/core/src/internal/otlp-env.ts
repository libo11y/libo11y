/**
 * Shared OTLP signal configuration and OTEL_EXPORTER_OTLP_* environment resolution.
 *
 * Precedence is uniform across runtimes:
 *   options.<signal> > options (shared) > env.OTEL_EXPORTER_OTLP_<SIGNAL>_* >
 *   env.OTEL_EXPORTER_OTLP_* > profile defaults.
 *
 * Runtime compatibility differences are explicit parameters on OtlpEnvProfile:
 * - envKeys: "full" (server, workers, opt-in web/RN) vs "endpoint-and-protocol" (default web/RN)
 * - urlMode: "standard" (warn + fallback), "resolve-relative" (web), or "require-absolute" (RN)
 * - timeoutParseMode: "upstream-number" (finite positive floats for server) vs "strict-uint"
 */
import { diag } from "@opentelemetry/api";
import { O11yError } from "../errors.ts";
import type { Signal } from "../telemetry.ts";

/** OTLP signal name. */
export type OtlpSignal = Signal;

/** OTLP HTTP body compression. */
export type OtlpCompression = "gzip" | "none";

/** OTLP metrics aggregation temporality preference. */
export type OtlpTemporalityPreference = "cumulative" | "delta" | "lowmemory";

/** Parsing mode for OTEL_EXPORTER_OTLP_*_HEADERS environment variables. */
export type OtlpHeaderParseMode = "standard" | "upstream-baggage";

/** Parsing mode for OTEL_EXPORTER_OTLP_*_COMPRESSION environment variables. */
export type OtlpCompressionParseMode = "case-insensitive" | "case-sensitive";

/** Environment map passed to OTLP config resolution. */
export type OtlpEnv = Readonly<Record<string, string | undefined>>;

/** Default per-export timeout in milliseconds per the OTLP specification. */
export const DEFAULT_OTLP_TIMEOUT_MILLIS = 10_000;

/** Per-signal overrides accepted inside OtlpSignalOptions. */
export interface OtlpSignalOverride {
  readonly endpoint?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly compression?: OtlpCompression | undefined;
  readonly timeoutMillis?: number | undefined;
  readonly protocol?: string | undefined;
  readonly temporalityPreference?: OtlpTemporalityPreference | undefined;
}

/** Explicit code options accepted by resolveOtlpSignalConfig. */
export interface OtlpSignalOptions {
  readonly endpoint?: string | undefined;
  readonly tracesEndpoint?: string | undefined;
  readonly metricsEndpoint?: string | undefined;
  readonly logsEndpoint?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly compression?: OtlpCompression | undefined;
  readonly timeoutMillis?: number | undefined;
  readonly protocol?: string | undefined;
  readonly temporalityPreference?: OtlpTemporalityPreference | undefined;
  readonly traces?: OtlpSignalOverride | undefined;
  readonly metrics?: OtlpSignalOverride | undefined;
  readonly logs?: OtlpSignalOverride | undefined;
  /** When true, env is skipped completely. */
  readonly hermetic?: boolean | undefined;
  /** Base URL used when profile.urlMode is "resolve-relative". */
  readonly baseUrl?: string | undefined;
}

/** Runtime compatibility profile for OTLP env and option resolution. */
export interface OtlpEnvProfile {
  /** Which OTEL_EXPORTER_OTLP_* env keys are read when not hermetic. */
  readonly envKeys: "full" | "endpoint-and-protocol";
  /** How endpoint URLs are validated or resolved. */
  readonly urlMode: "standard" | "resolve-relative" | "require-absolute";
  /** How OTEL_EXPORTER_OTLP_*_TIMEOUT env strings are parsed. */
  readonly timeoutParseMode: "upstream-number" | "strict-uint";
  /**
   * How OTEL_EXPORTER_OTLP_*_HEADERS env strings are parsed.
   * Defaults to "standard". Use "upstream-baggage" for server 0.7/0.8 compatibility (strips
   * ";..." parameters and skips pairs with empty values so an empty signal header never clears
   * a shared credential).
   */
  readonly headerParseMode?: OtlpHeaderParseMode | undefined;
  /**
   * How OTEL_EXPORTER_OTLP_*_COMPRESSION env strings are matched.
   * Defaults to "case-insensitive". Use "case-sensitive" for server 0.7/0.8 compatibility
   * (accepts exact lowercase "gzip" or "none" only).
   */
  readonly compressionParseMode?: OtlpCompressionParseMode | undefined;
  /** Fallback base endpoint (joined with /v1/<signal>) when none is configured. */
  readonly defaultEndpoint: string | undefined;
  /** Default compression when neither option nor env sets one. */
  readonly defaultCompression: OtlpCompression;
  /** Default OTLP protocol when neither option nor env sets one. */
  readonly defaultProtocol: string;
  /** Default export timeout in milliseconds. Defaults to 10_000. */
  readonly defaultTimeoutMillis?: number | undefined;
  /** Default metrics temporality preference. Defaults to "cumulative". */
  readonly defaultTemporalityPreference?: OtlpTemporalityPreference | undefined;
  /** Default base URL for "resolve-relative" when options.baseUrl is unset. */
  readonly baseUrl?: string | undefined;
}

/** Resolved OTLP configuration for one signal. */
export interface ResolvedOtlpSignalConfig {
  readonly url: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly compression: OtlpCompression;
  readonly timeoutMillis: number;
  readonly protocol: string;
  readonly temporalityPreference: OtlpTemporalityPreference;
}

function setHeaderCaseInsensitive(
  out: Record<string, string>,
  lowerKeys: Map<string, string>,
  key: string,
  value: string,
): void {
  const lower = key.toLowerCase();
  const existing = lowerKeys.get(lower);
  if (existing !== undefined && existing !== key) delete out[existing];
  lowerKeys.set(lower, key);
  Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
}

function mergeHeadersCaseInsensitive(
  ...layers: readonly (Readonly<Record<string, string>> | undefined)[]
): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerKeys = new Map<string, string>();
  for (const layer of layers) {
    if (layer === undefined) continue;
    for (const [key, value] of Object.entries(layer)) {
      setHeaderCaseInsensitive(out, lowerKeys, key, value);
    }
  }
  return out;
}

/**
 * Parses a W3C/OTLP comma-separated key=value header list (such as OTEL_EXPORTER_OTLP_HEADERS).
 * Keys and values are trimmed and percent-decoded; pairs without "=" or with empty keys or invalid
 * percent escapes are skipped.
 *
 * In "upstream-baggage" mode (matching `@opentelemetry/core`'s parseKeyPairsIntoRecord used by
 * server 0.7/0.8), anything from the first ";" onward in a pair is stripped and pairs with empty
 * values are skipped so an empty signal-level entry never erases a shared credential.
 */
export function parseOtlpHeaders(
  raw: string | undefined,
  mode: OtlpHeaderParseMode = "standard",
): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === undefined) return out;
  const lowerKeys = new Map<string, string>();
  for (const pair of raw.split(",")) {
    const keyPairPart =
      mode === "upstream-baggage"
        ? (() => {
            const semi = pair.indexOf(";");
            return semi < 0 ? pair : pair.slice(0, semi);
          })()
        : pair;
    const eq = keyPairPart.indexOf("=");
    if (eq <= 0) continue;
    const rawKey = keyPairPart.slice(0, eq).trim();
    const rawVal = keyPairPart.slice(eq + 1).trim();
    if (rawKey === "") continue;
    if (mode === "upstream-baggage" && rawVal === "") continue;
    try {
      const key = decodeURIComponent(rawKey);
      const value = decodeURIComponent(rawVal);
      if (key === "") continue;
      if (mode === "upstream-baggage" && value === "") continue;
      setHeaderCaseInsensitive(out, lowerKeys, key, value);
    } catch {
      // Malformed percent-encoding is skipped.
    }
  }
  return out;
}

/** Appends v1/<signal> to a base endpoint URL, inserting a single slash when absent. */
export function joinOtlpSignalPath(base: string, signal: OtlpSignal): string {
  return `${base.endsWith("/") ? base : `${base}/`}v1/${signal}`;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function parseCompression(
  value: string | undefined,
  mode: OtlpCompressionParseMode = "case-insensitive",
): OtlpCompression | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined) return undefined;
  const v = mode === "case-sensitive" ? trimmed : trimmed.toLowerCase();
  return v === "gzip" || v === "none" ? v : undefined;
}

function parseTemporality(value: string | undefined): OtlpTemporalityPreference | undefined {
  const v = value?.trim().toLowerCase();
  return v === "cumulative" || v === "delta" || v === "lowmemory" ? v : undefined;
}

function parseTimeoutEnv(
  value: string | undefined,
  mode: OtlpEnvProfile["timeoutParseMode"],
): number | undefined {
  const trimmed = nonEmpty(value);
  if (trimmed === undefined) return undefined;
  if (mode === "upstream-number") {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  if (!/^[0-9]+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

function validOptionTimeout(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function flatSignalEndpoint(options: OtlpSignalOptions, signal: OtlpSignal): string | undefined {
  switch (signal) {
    case "traces":
      return options.tracesEndpoint;
    case "metrics":
      return options.metricsEndpoint;
    case "logs":
      return options.logsEndpoint;
  }
}

function validateStandardUrl(candidate: string, signal: OtlpSignal, source: string): string | undefined {
  try {
    // Validate syntax while preserving upstream's string representation (trailing path/query join).
    new URL(candidate);
    return candidate;
  } catch {
    diag.warn(`o11y: invalid OTLP ${signal} endpoint from ${source}; falling back`);
    return undefined;
  }
}

function resolveUrl(
  signal: OtlpSignal,
  options: OtlpSignalOptions,
  env: OtlpEnv,
  profile: OtlpEnvProfile,
): string | undefined {
  const upper = signal.toUpperCase();
  const signalOption = nonEmpty(options[signal]?.endpoint) ?? nonEmpty(flatSignalEndpoint(options, signal));
  const sharedOption = nonEmpty(options.endpoint);
  const signalEnv = nonEmpty(env[`OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`]);
  const sharedEnv = nonEmpty(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const fallback =
    profile.defaultEndpoint === undefined ? undefined : joinOtlpSignalPath(profile.defaultEndpoint, signal);

  if (profile.urlMode === "standard") {
    const candidates: readonly (readonly [string | undefined, boolean, string])[] = [
      [signalOption, false, `${signal} endpoint option`],
      [sharedOption, true, "endpoint option"],
      [signalEnv, false, `OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`],
      [sharedEnv, true, "OTEL_EXPORTER_OTLP_ENDPOINT"],
    ];
    for (const [candidate, appendSignalPath, source] of candidates) {
      if (candidate === undefined) continue;
      const valid = validateStandardUrl(candidate, signal, source);
      if (valid !== undefined) return appendSignalPath ? joinOtlpSignalPath(valid, signal) : valid;
    }
    return fallback;
  }

  const raw =
    signalOption ??
    (sharedOption === undefined ? undefined : joinOtlpSignalPath(sharedOption, signal)) ??
    signalEnv ??
    (sharedEnv === undefined ? undefined : joinOtlpSignalPath(sharedEnv, signal)) ??
    fallback;
  if (raw === undefined) return undefined;

  if (profile.urlMode === "resolve-relative") {
    const base = options.baseUrl ?? profile.baseUrl;
    try {
      return new URL(raw, base).href;
    } catch {
      diag.warn(`libo11y: the OTLP ${signal} endpoint is not a URL; ${signal} are not exported`);
      return undefined;
    }
  }

  // urlMode === "require-absolute": validate shared base URL before joining /v1/<signal>
  const baseCandidate = signalOption ?? sharedOption ?? signalEnv ?? sharedEnv;
  if (
    signalOption === undefined &&
    (sharedOption !== undefined || (signalEnv === undefined && sharedEnv !== undefined))
  ) {
    let baseParsed: URL | undefined;
    try {
      baseParsed = baseCandidate === undefined ? undefined : new URL(baseCandidate);
    } catch {
      baseParsed = undefined;
    }
    if (baseParsed === undefined || (baseParsed.protocol !== "http:" && baseParsed.protocol !== "https:")) {
      throw new O11yError(
        "INVALID_OPTION",
        `o11y: OTLP ${signal} endpoint must be an absolute http(s) URL, got ${JSON.stringify(baseCandidate)}`,
      );
    }
  }
  let parsed: URL | undefined;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new O11yError(
      "INVALID_OPTION",
      `o11y: OTLP ${signal} endpoint must be an absolute http(s) URL, got ${JSON.stringify(raw)}`,
    );
  }
  return parsed.href;
}

/**
 * Resolves the effective OTLP export configuration for one signal under profile.
 * When options.hermetic is true, env is ignored completely.
 */
export function resolveOtlpSignalConfig(
  signal: OtlpSignal,
  options: OtlpSignalOptions,
  env: OtlpEnv,
  profile: OtlpEnvProfile,
): ResolvedOtlpSignalConfig {
  const effectiveEnv: OtlpEnv = options.hermetic === true ? {} : env;
  const fullEnv = profile.envKeys === "full";
  const upper = signal.toUpperCase();
  const sigOpts = options[signal];

  const url = resolveUrl(signal, options, effectiveEnv, profile);

  const headerMode: OtlpHeaderParseMode = profile.headerParseMode ?? "standard";
  const compressionMode: OtlpCompressionParseMode = profile.compressionParseMode ?? "case-insensitive";

  const headers: Record<string, string> = mergeHeadersCaseInsensitive(
    fullEnv ? parseOtlpHeaders(effectiveEnv.OTEL_EXPORTER_OTLP_HEADERS, headerMode) : undefined,
    fullEnv ? parseOtlpHeaders(effectiveEnv[`OTEL_EXPORTER_OTLP_${upper}_HEADERS`], headerMode) : undefined,
    options.headers,
    sigOpts?.headers,
  );

  const compression: OtlpCompression =
    parseCompression(sigOpts?.compression, compressionMode) ??
    parseCompression(options.compression, compressionMode) ??
    (fullEnv
      ? parseCompression(effectiveEnv[`OTEL_EXPORTER_OTLP_${upper}_COMPRESSION`], compressionMode)
      : undefined) ??
    (fullEnv ? parseCompression(effectiveEnv.OTEL_EXPORTER_OTLP_COMPRESSION, compressionMode) : undefined) ??
    profile.defaultCompression;

  const timeoutMillis: number =
    validOptionTimeout(sigOpts?.timeoutMillis) ??
    validOptionTimeout(options.timeoutMillis) ??
    (fullEnv
      ? parseTimeoutEnv(effectiveEnv[`OTEL_EXPORTER_OTLP_${upper}_TIMEOUT`], profile.timeoutParseMode)
      : undefined) ??
    (fullEnv
      ? parseTimeoutEnv(effectiveEnv.OTEL_EXPORTER_OTLP_TIMEOUT, profile.timeoutParseMode)
      : undefined) ??
    profile.defaultTimeoutMillis ??
    DEFAULT_OTLP_TIMEOUT_MILLIS;

  const protocol: string =
    nonEmpty(sigOpts?.protocol) ??
    nonEmpty(options.protocol) ??
    nonEmpty(effectiveEnv[`OTEL_EXPORTER_OTLP_${upper}_PROTOCOL`]) ??
    nonEmpty(effectiveEnv.OTEL_EXPORTER_OTLP_PROTOCOL) ??
    profile.defaultProtocol;

  const temporalityPreference: OtlpTemporalityPreference =
    parseTemporality(sigOpts?.temporalityPreference) ??
    parseTemporality(options.temporalityPreference) ??
    (fullEnv
      ? parseTemporality(effectiveEnv.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE)
      : undefined) ??
    profile.defaultTemporalityPreference ??
    "cumulative";

  return { url, headers, compression, timeoutMillis, protocol, temporalityPreference };
}
