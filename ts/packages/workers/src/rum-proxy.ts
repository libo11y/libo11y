/**
 * Authenticated RUM gateway proxy helper for Cloudflare Workers.
 *
 * Forwards same-origin `/_o11y/...` RUM ingest, replay, remote config, and source map/dSYM upload
 * requests to `o11yrum-gateway` (typically over a Workers VPC Service binding), stripping
 * untrusted client forwarding headers, inbound `cf-*` headers (including `cf-ipcountry`), cookies,
 * non-upload `authorization`, and any inbound hop-credential header.
 *
 * When `trustedEdge` is configured with a non-blank shared secret, `cf-ipcountry` is populated
 * strictly from Cloudflare's platform-authenticated `request.cf.country` (valid 2-letter ASCII
 * ISO code excluding `XX` and `T1`) and the configured hop-credential header is attached so the
 * gateway's dedicated trusted-edge listener authenticates the hop.
 */
import type { WorkersFetch } from "./exporters.ts";

/** Default URL path prefix served by the RUM proxy. */
export const DEFAULT_RUM_PROXY_PREFIX = "/_o11y";

/** Default HTTP header carrying the shared trusted-edge hop credential. */
export const DEFAULT_TRUSTED_EDGE_HEADER = "x-o11y-edge-secret";

/** Trusted-edge hop authentication settings for {@link RumProxyOptions}. */
export interface RumTrustedEdgeOptions {
  /** Shared secret matching the gateway's `edge.trusted_ingresses[].secret_file`. */
  readonly secret: string;
  /** Header carrying the shared secret. Defaults to `"x-o11y-edge-secret"`. */
  readonly header?: string;
}

/** Configuration for {@link buildRumUpstreamRequest}, {@link proxyRum}, and {@link createRumProxy}. */
export interface RumProxyOptions {
  /** Upstream RUM gateway origin (e.g. `"http://o11yrum-gateway.o11y-rum.svc.cluster.local:8081"`). */
  readonly gatewayOrigin: string;
  /**
   * Fetch function reaching the gateway (e.g. `(req) => env.RUM_GATEWAY.fetch(req)`).
   * When omitted (such as local development without a gateway binding), `proxyRum` returns 404.
   */
  readonly fetch?: WorkersFetch;
  /** URL path prefix forwarded by the proxy. Defaults to `"/_o11y"`. */
  readonly prefix?: string;
  /**
   * Optional trusted-edge authentication configuration. When provided with a non-blank `secret`,
   * populates `cf-ipcountry` strictly from Cloudflare's `request.cf.country` (never trusting any
   * inbound `cf-ipcountry` header) and sets the configured hop-credential header.
   */
  readonly trustedEdge?: RumTrustedEdgeOptions;
  /** Optional error callback invoked on upstream transport failure. Defaults to `console.warn`. */
  readonly onError?: (error: unknown) => void;
}

const DROPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "forwarded",
  "x-real-ip",
  "true-client-ip",
]);

const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const UNKNOWN_COUNTRIES = new Set(["XX", "T1"]);

function normalizePrefix(prefix: string | undefined): string {
  const trimmed = (prefix ?? DEFAULT_RUM_PROXY_PREFIX).trim();
  if (trimmed === "" || trimmed === "/") return "/";
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  let end = withLead.length;
  while (end > 1 && withLead.charCodeAt(end - 1) === 0x2f) end--;
  return withLead.slice(0, end);
}

function validCountryCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const upper = raw.trim().toUpperCase();
  if (!COUNTRY_CODE_RE.test(upper) || UNKNOWN_COUNTRIES.has(upper)) return undefined;
  return upper;
}

/**
 * Reports whether `pathname` belongs to the RUM proxy prefix (default `"/_o11y"`), rejecting
 * scheme-relative authorities (`//...`, `/\...`) and path traversal outside the prefix.
 */
export function isRumProxyPath(pathname: string, prefix: string = DEFAULT_RUM_PROXY_PREFIX): boolean {
  if (!pathname.startsWith("/") || pathname.startsWith("//") || pathname.startsWith("/\\")) return false;
  let resolvedUrl: URL;
  try {
    resolvedUrl = new URL(pathname, "http://worker");
  } catch {
    return false;
  }
  if (resolvedUrl.origin !== "http://worker") return false;
  const resolved = resolvedUrl.pathname;
  const normalized = normalizePrefix(prefix);
  if (normalized === "/") return true;
  return resolved === normalized || resolved.startsWith(`${normalized}/`);
}

/**
 * Constructs the sanitized upstream `Request` to forward to `o11yrum-gateway`.
 *
 * Always strips `authorization` (except on `POST` to `${prefix}/v1/sourcemaps` and
 * `${prefix}/v1/dsyms`), `cookie`, `host`, `forwarded`, `x-forwarded-*`, `x-real-ip`,
 * `true-client-ip`, all inbound `cf-*` headers, and any inbound hop-credential header.
 * Rebuilds `x-forwarded-for` strictly from `cf-connecting-ip`.
 */
export function buildRumUpstreamRequest(request: Request, options: RumProxyOptions): Request {
  const prefix = normalizePrefix(options.prefix);
  const url = new URL(request.url);
  const secret = options.trustedEdge?.secret.trim();
  const trustedActive = secret !== undefined && secret !== "";
  const configuredHeader = options.trustedEdge?.header?.trim().toLowerCase();
  const secretHeader =
    configuredHeader !== undefined && configuredHeader !== ""
      ? configuredHeader
      : DEFAULT_TRUSTED_EDGE_HEADER;

  const headers = new Headers();
  request.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (DROPPED_HEADERS.has(lower)) return;
    if (lower.startsWith("x-forwarded-")) return;
    if (lower === DEFAULT_TRUSTED_EDGE_HEADER || lower === secretHeader) return;
    if (lower.startsWith("cf-")) return;
    headers.set(lower, value);
  });

  const base = prefix === "/" ? "" : prefix;
  const uploadPaths = new Set([`${base}/v1/sourcemaps`, `${base}/v1/dsyms`]);
  const authorization = request.headers.get("authorization");
  if (authorization !== null && request.method.toUpperCase() === "POST" && uploadPaths.has(url.pathname)) {
    headers.set("authorization", authorization);
  }

  const visitor = request.headers.get("cf-connecting-ip")?.trim();
  if (visitor !== undefined && visitor !== "") {
    headers.set("x-forwarded-for", visitor);
  }

  const cfCountry = validCountryCode(
    (request as { readonly cf?: { readonly country?: unknown } }).cf?.country,
  );
  if (trustedActive) {
    // Trusted-edge mode: never copy client-supplied cf-ipcountry; use only Cloudflare's request.cf.country.
    if (cfCountry !== undefined) headers.set("cf-ipcountry", cfCountry);
    headers.set(secretHeader, secret);
  } else {
    // Legacy non-enforcing ingress: prefer request.cf.country, else preserve inbound cf-ipcountry.
    if (cfCountry !== undefined) {
      headers.set("cf-ipcountry", cfCountry);
    } else {
      const inboundCountry = request.headers.get("cf-ipcountry");
      if (inboundCountry !== null) headers.set("cf-ipcountry", inboundCountry);
    }
  }

  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;
  const upstreamUrl = new URL(options.gatewayOrigin);
  upstreamUrl.pathname = url.pathname;
  upstreamUrl.search = url.search;
  upstreamUrl.hash = "";
  return new Request(upstreamUrl.toString(), {
    method: request.method,
    headers,
    redirect: "manual",
    ...(hasBody ? { body: request.body, duplex: "half" } : {}),
  } as RequestInit);
}

/**
 * Forwards a single RUM request to the configured gateway, returning 404 for non-RUM paths or
 * when `options.fetch` is undefined, and 502 (after logging a warning) on upstream transport error.
 */
export async function proxyRum(request: Request, options: RumProxyOptions): Promise<Response> {
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  if (!isRumProxyPath(pathname, options.prefix)) {
    return new Response("Not Found", { status: 404 });
  }
  if (options.fetch === undefined) {
    return new Response("no RUM gateway configured", { status: 404 });
  }
  const upstream = buildRumUpstreamRequest(request, options);
  try {
    return await options.fetch(upstream);
  } catch (err) {
    if (options.onError !== undefined) {
      try {
        options.onError(err);
      } catch {
        // Error callback never breaks the 502 response.
      }
    } else {
      try {
        console.warn(`o11y: RUM gateway unreachable: ${err instanceof Error ? err.message : String(err)}`);
      } catch {
        // Nothing left to log to.
      }
    }
    return new Response("RUM gateway unreachable", { status: 502 });
  }
}

/**
 * Creates a reusable Worker fetch handler for forwarding `/_o11y/...` RUM requests to
 * `o11yrum-gateway`.
 */
export function createRumProxy(options: RumProxyOptions): (request: Request) => Promise<Response> {
  return (request: Request) => proxyRum(request, options);
}
