/**
 * The OTLP/HTTP JSON Transport over fetch, fetch keepalive and sendBeacon.
 * Delegates status classification, Retry-After parsing, gzip compression, bounded 2xx
 * partialSuccess inspection, and abort/timeout signal composition to @libo11y/core/internal.
 */
import {
  canGzip,
  classifyHttpStatus,
  combineAbortSignals,
  DEFAULT_OTLP_TIMEOUT_MILLIS,
  gzipBytes,
  inspectPartialSuccess,
  readBoundedResponseBytes,
  timeoutSignal,
} from "@libo11y/core/internal";
import type { OtlpSignal } from "../contracts/otlp.ts";
import type { SendRequest, SendResult, Transport } from "../contracts/transport.ts";
import type { SignalEndpoints } from "./endpoints.ts";
import { pristineFetch, pristineSendBeacon } from "./pristine.ts";
import { WEB_STATUS_POLICY } from "./retry.ts";

/** The largest body fetch keepalive and sendBeacon take, and the keepalive bytes in flight per document. */
export const UNLOAD_BODY_LIMIT = 65_536;

/** Per-signal transport overrides for headers, compression, and request timeout. */
export interface SignalTransportConfig {
  readonly headers?: Readonly<Record<string, string>>;
  readonly compression?: "gzip" | "none";
  readonly timeoutMillis?: number;
}

/** Options for createHttpTransport. */
export interface HttpTransportOptions {
  readonly endpoints: SignalEndpoints;
  readonly headers?: Readonly<Record<string, string>>;
  /** Default "gzip". */
  readonly compression?: "gzip" | "none";
  /** Default 10000. */
  readonly timeoutMillis?: number;
  /** Per-signal transport overrides, beating shared headers/compression/timeoutMillis. */
  readonly signalOptions?: Readonly<Partial<Record<OtlpSignal, SignalTransportConfig>>>;
  /** Default pristineFetch. */
  readonly fetch?: typeof fetch;
  /** Default pristineSendBeacon; pass undefined explicitly where beacons do not exist (MV3 workers). */
  readonly sendBeacon?: ((url: string, data: BodyInit) => boolean) | undefined;
  /** Defaults to a function that returns `navigator.onLine !== false`. */
  readonly isOnline?: () => boolean;
}

const UNLOAD_BUDGET: SendResult = { kind: "retry", reason: "unload budget" };
const decoder = new TextDecoder();
const JSON_RESPONSE_SERIALIZER = {
  deserializeResponse(data: Uint8Array): unknown {
    return JSON.parse(decoder.decode(data));
  },
};

function navigatorOnline(): boolean {
  return (globalThis as { navigator?: { onLine?: boolean } }).navigator?.onLine !== false;
}

function errorName(err: unknown): string {
  return typeof err === "object" && err !== null && "name" in err ? String(err.name) : "";
}

function classify(res: Response): SendResult {
  const classified = classifyHttpStatus(res.status, res.headers.get("Retry-After"), WEB_STATUS_POLICY);
  if (classified.kind === "ok") return { kind: "ok" };
  const reason = `HTTP ${res.status}`;
  if (classified.kind === "fatal") return { kind: "fatal", reason, status: res.status };
  return classified.retryAfterMillis === undefined
    ? { kind: "retry", reason }
    : { kind: "retry", reason, retryAfterMillis: classified.retryAfterMillis };
}

interface EffectiveSignalConfig {
  readonly headers: Readonly<Record<string, string>>;
  readonly hasHeaders: boolean;
  readonly gzipOn: boolean;
  readonly timeoutMillis: number;
}

/**
 * Builds the HTTP Transport. Each send posts the batch to its signal's URL with Content-Type
 * application/json. "normal" uses fetch with an AbortSignal timeout, gzip-compresses the body with
 * Content-Encoding gzip when compression is on and the runtime can, and inspects bounded 2xx
 * responses for partialSuccess rejections. "unload" never compresses and skips 2xx body inspection,
 * so the request is issued synchronously. It uses fetch with keepalive when the body fits
 * UNLOAD_BODY_LIMIT and the keepalive bytes in flight leave room, else sendBeacon with the
 * uncompressed body as an application/json Blob when no headers are configured for that signal and
 * it fits, else a retry result with reason "unload budget". Offline (isOnline false) is a retry
 * without a request. A signal without a URL is fatal. Statuses map as SendResult documents, with
 * Retry-After parsed for 429 and 503.
 */
export function createHttpTransport(opts: HttpTransportOptions): Transport {
  const fetchImpl = opts.fetch ?? pristineFetch;
  const sendBeacon = "sendBeacon" in opts ? opts.sendBeacon : pristineSendBeacon;
  const isOnline = opts.isOnline ?? navigatorOnline;
  const defaultTimeoutMillis = opts.timeoutMillis ?? DEFAULT_OTLP_TIMEOUT_MILLIS;
  const defaultGzipOn = (opts.compression ?? "gzip") === "gzip";
  const defaultUserHeaders = opts.headers ?? {};
  const defaultHasHeaders = Object.keys(defaultUserHeaders).length > 0;
  const encoder = new TextEncoder();
  // The keepalive bytes this transport has in flight; the browser refuses a keepalive fetch past
  // 64 KiB in flight per document, so the transport never asks for one it would refuse.
  let keepaliveInFlight = 0;

  function configFor(sig: OtlpSignal): EffectiveSignalConfig {
    const override = opts.signalOptions?.[sig];
    if (override === undefined) {
      return {
        headers: defaultUserHeaders,
        hasHeaders: defaultHasHeaders,
        gzipOn: defaultGzipOn,
        timeoutMillis: defaultTimeoutMillis,
      };
    }
    const headers = override.headers ?? defaultUserHeaders;
    return {
      headers,
      hasHeaders: Object.keys(headers).length > 0,
      gzipOn: override.compression !== undefined ? override.compression === "gzip" : defaultGzipOn,
      timeoutMillis: override.timeoutMillis ?? defaultTimeoutMillis,
    };
  }

  async function post(
    otlpSignal: OtlpSignal,
    url: string,
    body: Uint8Array,
    gzipped: boolean,
    keepalive: boolean,
    abort: AbortSignal | undefined,
    cfg: EffectiveSignalConfig,
  ): Promise<SendResult> {
    if (fetchImpl === undefined) return { kind: "fatal", reason: "fetch is unavailable" };
    const timeout = timeoutSignal(cfg.timeoutMillis);
    const signal = combineAbortSignals([timeout.signal, abort]);
    try {
      const headers = new Headers(cfg.headers);
      headers.set("Content-Type", "application/json");
      if (gzipped) headers.set("Content-Encoding", "gzip");
      const res = await fetchImpl(url, {
        method: "POST",
        headers,
        body: body as Uint8Array<ArrayBuffer>,
        signal: signal.signal,
        ...(keepalive ? { keepalive: true } : {}),
      });
      const result = classify(res);
      if (!keepalive && result.kind === "ok") {
        const data = await readBoundedResponseBytes(res);
        inspectPartialSuccess(otlpSignal, res.status, data, JSON_RESPONSE_SERIALIZER);
      } else {
        res.body?.cancel().catch(() => {});
      }
      return result;
    } catch (err) {
      const name = errorName(err);
      if (name === "TimeoutError" || (name === "AbortError" && timeout.signal.aborted)) {
        return { kind: "retry", reason: "timeout" };
      }
      return { kind: "retry", reason: `network error: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      signal.dispose();
      timeout.dispose();
    }
  }

  function beacon(url: string, raw: Uint8Array): SendResult {
    try {
      const sent = sendBeacon?.(
        url,
        new Blob([raw as Uint8Array<ArrayBuffer>], { type: "application/json" }),
      );
      return sent === true ? { kind: "ok" } : { kind: "retry", reason: "beacon refused" };
    } catch (err) {
      return { kind: "retry", reason: `beacon refused: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // Unload sends are never compressed: CompressionStream resolves in a later task, and on a real
  // navigation the document is gone by then, so the request would never be issued. Everything up
  // to the keepalive fetch or the beacon runs synchronously in the hide or pagehide handler.
  async function unload(
    otlpSignal: OtlpSignal,
    url: string,
    raw: Uint8Array,
    abort: AbortSignal | undefined,
    cfg: EffectiveSignalConfig,
  ): Promise<SendResult> {
    const size = raw.byteLength;
    if (size <= UNLOAD_BODY_LIMIT && keepaliveInFlight + size <= UNLOAD_BODY_LIMIT) {
      keepaliveInFlight += size;
      try {
        return await post(otlpSignal, url, raw, false, true, abort, cfg);
      } finally {
        keepaliveInFlight -= size;
      }
    }
    if (sendBeacon !== undefined && !cfg.hasHeaders && raw.byteLength <= UNLOAD_BODY_LIMIT)
      return beacon(url, raw);
    return UNLOAD_BUDGET;
  }

  async function send(req: SendRequest): Promise<SendResult> {
    const url = opts.endpoints[req.signal];
    if (url === undefined) return { kind: "fatal", reason: `no OTLP endpoint for ${req.signal}` };
    if (!isOnline()) return { kind: "retry", reason: "offline" };
    const cfg = configFor(req.signal);
    const raw = encoder.encode(req.body);
    if (req.mode === "unload") return unload(req.signal, url, raw, req.abortSignal, cfg);
    const compressed = cfg.gzipOn && canGzip() ? await gzipBytes(raw) : undefined;
    return post(req.signal, url, compressed ?? raw, compressed !== undefined, false, req.abortSignal, cfg);
  }

  return {
    async send(req) {
      try {
        return await send(req);
      } catch (err) {
        return { kind: "retry", reason: `send failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };
}
