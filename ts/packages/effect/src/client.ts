/**
 * Effect 4 client telemetry and single-carrier gated propagation layers:
 *
 * - createTelemetryRef / clientLayer: late-bound Effect Tracer, Logger, and Metrics layers built on
 *   @effect/opentelemetry's OtelTracer.make (never creating a duplicate SDK) so
 *   module-level runtimes activate seamlessly once lazy browser RUM or native setup finishes.
 * - httpClientLayer / stripHttpRpcSerialization / rpcProtocolHttpLayer: enforces one gated carrier
 *   per HTTP hop. Injects configured propagator headers inside FetchHttpClient.Fetch with
 *   HttpClient.TracerPropagationEnabled = false, uses PropagationConfig.fetch (pristineFetch on
 *   web, depth-guarded untracedFetch on bare React Native), strips all propagator fields before
 *   injection and on blocked requests, applies runtime-explicit redirect handling, and strips
 *   { traceId, spanId, sampled } from HTTP RPC request bodies at the RpcSerialization boundary.
 * - gateWebSocketConstructor / webSocketConstructorLayer / gateSocketRpcProtocol: enforces
 *   write-time consent and destination gating on WebSocket RPC envelopes right before wire send
 *   (after Socket.fromWebSocket's latch.whenOpen resumes), plus protocol-level gating for custom
 *   or binary socket serializations.
 */
import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import type { Telemetry } from "@libo11y/core";
import { getPropagationConfig, type PropagationConfig } from "@libo11y/core/internal";
import {
  INVALID_SPAN_CONTEXT,
  type Context as OtelContext,
  type Span as OtelSpan,
  type SpanOptions as OtelSpanOptions,
  type Tracer as OtelTracerApi,
  context as otelContext,
  trace as otelTrace,
  type TextMapSetter,
} from "@opentelemetry/api";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { constFalse, constTrue } from "effect/Function";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpMethod } from "effect/http/HttpMethod";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import * as Tracer from "effect/Tracer";
import * as Version from "effect/Version";
import { contextTracerLayer } from "./context-tracer.ts";
import { makeDynamicLogger } from "./logger.ts";
import { dynamicMetricsLayer } from "./metrics.ts";
import { activePropagatedSpan, contextOfSpan } from "./span-context.ts";
import { isClientTelemetry } from "./tracer.ts";

/** Runtime category controlling HTTP redirect handling when trace headers are injected. */
export type ClientRuntime = "browser" | "react-native" | "server";

/** Fetch redirect handling mode. */
export type RedirectMode = "error" | "follow" | "manual";

/**
 * Mutable reference to a libo11y Telemetry handle for late-bound client setups (such as
 * after-first-paint dynamic RUM loading in browsers). While unset (undefined), telemetry stays dark
 * and outbound trace propagation is suppressed.
 */
export interface TelemetryRef {
  get(): Telemetry | undefined;
  set(telemetry: Telemetry | undefined): void;
}

/** Either a concrete Telemetry handle or a live TelemetryRef. */
export type TelemetrySource = Telemetry | TelemetryRef;

const refSubscribers = new WeakMap<TelemetryRef, Set<(telemetry: Telemetry | undefined) => void>>();

/** Creates a live TelemetryRef, optionally seeded with an already-initialized Telemetry handle. */
export function createTelemetryRef(initial?: Telemetry): TelemetryRef {
  let current: Telemetry | undefined = initial;
  const listeners = new Set<(telemetry: Telemetry | undefined) => void>();
  const ref: TelemetryRef = {
    get: () => current,
    set: (telemetry) => {
      current = telemetry;
      for (const listener of listeners) {
        try {
          listener(telemetry);
        } catch {
          // Listeners must never break telemetry attachment.
        }
      }
    },
  };
  refSubscribers.set(ref, listeners);
  return ref;
}

function isTelemetryRef(source: TelemetrySource): source is TelemetryRef {
  return typeof (source as { readonly get?: unknown }).get === "function";
}

function resolveTelemetry(source: TelemetrySource | undefined): Telemetry | undefined {
  if (source === undefined) return undefined;
  return isTelemetryRef(source) ? source.get() : source;
}

function subscribeTelemetry(
  source: TelemetrySource,
  listener: (telemetry: Telemetry | undefined) => void,
): void {
  if (!isTelemetryRef(source)) return;
  refSubscribers.get(source)?.add(listener);
}

/** Options for {@link clientLayer}. */
export interface ClientLayerOptions {
  /**
   * How the libo11y logger joins Effect's loggers. "replace" (default) replaces Effect's loggers,
   * "merge" keeps existing loggers beside it, and "none" installs no logger.
   */
  readonly logger?: "replace" | "merge" | "none";
  /** Bridge Effect metrics to the telemetry's meter provider once loaded. Default true. */
  readonly metrics?: boolean;
}

function makeNoopOtelSpan(): OtelSpan {
  return otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT);
}

function makeDelegatingOtelTracer(getTelemetry: () => Telemetry | undefined): OtelTracerApi {
  let cachedProvider: Telemetry["tracerProvider"] | undefined;
  let cachedTracer: OtelTracerApi | undefined;

  const currentTracer = (): OtelTracerApi | undefined => {
    const provider = getTelemetry()?.tracerProvider;
    if (provider === undefined) {
      cachedProvider = undefined;
      cachedTracer = undefined;
      return undefined;
    }
    if (provider !== cachedProvider || cachedTracer === undefined) {
      cachedProvider = provider;
      cachedTracer = provider.getTracer("effect", Version.getCurrentVersion());
    }
    return cachedTracer;
  };

  function startSpan(name: string, options?: OtelSpanOptions, ctx?: OtelContext): OtelSpan {
    const tracer = currentTracer();
    if (tracer === undefined) return makeNoopOtelSpan();
    return tracer.startSpan(name, options, ctx);
  }

  function startActiveSpan<F extends (span: OtelSpan) => unknown>(name: string, fn: F): ReturnType<F>;
  function startActiveSpan<F extends (span: OtelSpan) => unknown>(
    name: string,
    options: OtelSpanOptions,
    fn: F,
  ): ReturnType<F>;
  function startActiveSpan<F extends (span: OtelSpan) => unknown>(
    name: string,
    options: OtelSpanOptions,
    ctx: OtelContext,
    fn: F,
  ): ReturnType<F>;
  function startActiveSpan(
    name: string,
    arg2: OtelSpanOptions | ((span: OtelSpan) => unknown),
    arg3?: OtelContext | ((span: OtelSpan) => unknown),
    arg4?: (span: OtelSpan) => unknown,
  ): unknown {
    const tracer = currentTracer();
    if (typeof arg2 === "function") {
      return tracer === undefined ? arg2(makeNoopOtelSpan()) : tracer.startActiveSpan(name, arg2);
    }
    if (typeof arg3 === "function") {
      return tracer === undefined ? arg3(makeNoopOtelSpan()) : tracer.startActiveSpan(name, arg2, arg3);
    }
    const fn = arg4 as (span: OtelSpan) => unknown;
    return tracer === undefined
      ? fn(makeNoopOtelSpan())
      : tracer.startActiveSpan(name, arg2, arg3 as OtelContext, fn);
  }

  return { startSpan, startActiveSpan };
}

/**
 * Installs an Effect Tracer, Logger, and Metrics bridge over a concrete Telemetry or live
 * TelemetryRef using `@effect/opentelemetry`'s `OtelTracer.make` (never creating
 * a duplicate SDK or touching globals). When backed by a TelemetryRef that starts undefined, spans
 * and logs stay silent until `ref.set(telemetry)` runs and activate seamlessly thereafter.
 */
export function clientLayer(
  telemetryOrRef: TelemetrySource,
  options: ClientLayerOptions = {},
): Layer.Layer<OtelTracer.OtelTracer> {
  const getTelemetry = (): Telemetry | undefined => resolveTelemetry(telemetryOrRef);
  const delegatingTracer = makeDelegatingOtelTracer(getTelemetry);
  let asked: Telemetry | undefined;
  let client = false;
  const isClient = (): boolean => {
    const telemetry = getTelemetry();
    if (telemetry !== asked) {
      asked = telemetry;
      client = telemetry !== undefined && isClientTelemetry(telemetry);
    }
    return client;
  };
  const tracer = contextTracerLayer(OtelTracer.make, isClient).pipe(
    Layer.provideMerge(Layer.succeed(OtelTracer.OtelTracer, delegatingTracer)),
  );
  const logger =
    options.logger === "none"
      ? Layer.empty
      : Logger.layer([makeDynamicLogger(getTelemetry)], {
          mergeWithExisting: options.logger === "merge",
        });
  const metrics =
    options.metrics === false
      ? Layer.empty
      : dynamicMetricsLayer(telemetryOrRef, getTelemetry, (listener) =>
          subscribeTelemetry(telemetryOrRef, listener),
        );
  return Layer.mergeAll(tracer, logger, metrics);
}

const DEFAULT_CARRIER_HEADERS: readonly string[] = ["traceparent", "tracestate", "baggage"];
const DEFAULT_MAX_REDIRECTS = 20;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIP_HEADERS: readonly string[] = ["authorization", "proxy-authorization", "cookie"];
const BODY_ENTITY_HEADERS: readonly string[] = [
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-location",
];

const HEADERS_SETTER: TextMapSetter<Headers> = {
  set: (carrier, key, value) => {
    carrier.set(key, value);
  },
};

interface GatePredicates {
  readonly shouldPropagate?: ((url: URL) => boolean) | undefined;
  readonly isIgnored?: ((url: URL) => boolean) | undefined;
}

function parseUrlSafe(raw: string): URL | undefined {
  try {
    const loc = (globalThis as { readonly location?: { readonly href?: unknown } }).location;
    const base = typeof loc?.href === "string" ? loc.href : undefined;
    return base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    return undefined;
  }
}

function carrierHeaderNames(
  telemetry: Telemetry | undefined,
  extraFields: readonly string[] | undefined,
): string[] {
  const names = new Set<string>();
  const propFields = telemetry?.propagator.fields() ?? [];
  if (propFields.length === 0) {
    for (const f of DEFAULT_CARRIER_HEADERS) names.add(f);
  } else {
    for (const f of propFields) names.add(f);
  }
  if (extraFields !== undefined) {
    for (const f of extraFields) names.add(f);
  }
  return [...names];
}

function canPropagate(
  telemetry: Telemetry | undefined,
  propagation: PropagationConfig | undefined,
  url: URL,
  predicates: GatePredicates,
): boolean {
  if (telemetry === undefined) return false;
  try {
    if (propagation !== undefined) {
      if (!propagation.isRecording()) return false;
      if (propagation.isIgnored(url)) return false;
      if (!propagation.shouldPropagate(url)) return false;
    }
    if (predicates.isIgnored?.(url) === true) return false;
    if (predicates.shouldPropagate !== undefined && !predicates.shouldPropagate(url)) return false;
    return true;
  } catch {
    return false;
  }
}

function activeInjectionContext(): OtelContext {
  const active = otelContext.active();
  if (otelTrace.getSpan(active) !== undefined) return active;
  const span = activePropagatedSpan();
  return span === undefined ? active : contextOfSpan(span, active);
}

function isReadableStreamBody(body: RequestInit["body"] | undefined): boolean {
  return typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
}

/** Options for {@link httpClientLayer}. */
export interface HttpClientLayerOptions {
  /**
   * Additional propagation header names to strip before injection and on blocked requests, even
   * before a lazy TelemetryRef finishes loading. Always unioned with `telemetry.propagator.fields()`
   * (or `["traceparent", "tracestate", "baggage"]` while dark/unloaded).
   */
  readonly propagatorFields?: readonly string[];
  /**
   * Fetch redirect mode override. On server runtimes (`"server"`), `"follow"` (default) validates
   * redirects hop-by-hop with `redirect: "manual"` so disallowed hops never receive trace headers.
   * On browsers (`"browser"`), generic `httpClientLayer` defaults to `"follow"` (overridable to
   * `"error"`), while `rpcProtocolHttpLayer` defaults to `"error"` (overridable to `"follow"`).
   */
  readonly redirect?: RedirectMode;
  /** Maximum redirect hops followed in server hop-by-hop mode. Default 20. */
  readonly maxRedirects?: number;
  /** Explicit runtime override when the Telemetry handle carries no PropagationConfig metadata. */
  readonly runtime?: ClientRuntime;
  /** Optional additional destination gate predicate (ANDed with Telemetry's PropagationConfig). */
  readonly shouldPropagate?: (url: URL) => boolean;
  /** Optional additional ignore predicate (ORed with Telemetry's PropagationConfig). */
  readonly isIgnored?: (url: URL) => boolean;
  /** Optional fetch implementation override (takes precedence over PropagationConfig.fetch). */
  readonly fetch?: typeof fetch;
}

type TracerDisabledWhenPredicate = (request: HttpClientRequest.HttpClientRequest) => boolean;

function isHopTracerDisabled(
  disabledWhen: TracerDisabledWhenPredicate,
  method: string,
  url: URL,
  headers: Headers,
  body: HttpBody.HttpBody,
): boolean {
  try {
    const base = HttpClientRequest.make(method as HttpMethod)(url.href, { headers });
    const hopRequest = HttpClientRequest.makeWith(
      base.method,
      base.url,
      base.urlParams,
      base.hash,
      base.headers,
      body,
    );
    return disabledWhen(hopRequest);
  } catch {
    return true;
  }
}

const identityPreprocess: HttpClient.HttpClient.Preprocess<never, never> = (request) =>
  Effect.succeed(request);

function makeGatedFetch(
  telemetryOrRef: TelemetrySource,
  options: HttpClientLayerOptions,
  browserDefaultRedirect: RedirectMode | undefined,
  fallbackFetch: typeof fetch | undefined,
  requestTracerDisabled: boolean,
  disabledWhen: TracerDisabledWhenPredicate,
  requestBody: HttpBody.HttpBody,
): typeof fetch {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const predicates: GatePredicates = {
    shouldPropagate: options.shouldPropagate,
    isIgnored: options.isIgnored,
  };

  async function gatedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const telemetry = resolveTelemetry(telemetryOrRef);
    const propagation = getPropagationConfig(telemetry);
    const baseFetch = options.fetch ?? propagation?.fetch ?? fallbackFetch ?? globalThis.fetch;

    const requestObj = input instanceof Request ? input : undefined;
    const rawUrl =
      requestObj !== undefined ? requestObj.url : input instanceof URL ? input.href : String(input);
    const stripFields = carrierHeaderNames(telemetry, options.propagatorFields);
    const headers = new Headers(init?.headers ?? requestObj?.headers);
    for (const name of stripFields) {
      headers.delete(name);
    }

    const url = parseUrlSafe(rawUrl);
    if (url === undefined) {
      return baseFetch(input, { ...init, headers });
    }

    const runtime: ClientRuntime =
      options.runtime ?? propagation?.runtime ?? (telemetry === undefined ? "browser" : "server");

    const currentFiber = Fiber.getCurrent();
    const tracerDisabled =
      requestTracerDisabled ||
      (currentFiber !== undefined &&
        (!currentFiber.getRef(References.TracerEnabled) || currentFiber.getRef(Tracer.DisablePropagation)));

    const activeCtx = activeInjectionContext();
    let injected = false;
    if (!tracerDisabled && canPropagate(telemetry, propagation, url, predicates) && telemetry !== undefined) {
      try {
        telemetry.propagator.inject(activeCtx, headers, HEADERS_SETTER);
        injected = true;
      } catch {
        for (const name of stripFields) {
          headers.delete(name);
        }
      }
    }

    const defaultRedirect =
      runtime === "browser" && browserDefaultRedirect !== undefined ? browserDefaultRedirect : undefined;
    const effectiveRedirect: RedirectMode | undefined =
      (init?.redirect as RedirectMode | undefined) ?? options.redirect ?? defaultRedirect;

    // Non-browser runtimes (Node, Bun, Workers): validate redirects hop-by-hop whenever trace
    // headers were injected and redirect following is active.
    if (
      runtime === "server" &&
      injected &&
      (effectiveRedirect === undefined || effectiveRedirect === "follow")
    ) {
      const seenStripFields = new Set(stripFields);
      let currentUrl = url;
      let currentMethod = (init?.method ?? requestObj?.method ?? "GET").toUpperCase();
      let currentBody: RequestInit["body"] | undefined =
        init !== undefined && "body" in init ? init.body : requestObj?.body;
      let currentEffectBody: HttpBody.HttpBody = requestBody;
      let currentHeaders = headers;
      let currentDuplex = (init as { readonly duplex?: "half" } | undefined)?.duplex;

      for (let hops = 0; ; hops++) {
        const hopInit: RequestInit & { duplex?: "half" } = {
          ...init,
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody ?? null,
          redirect: "manual",
        };
        if (currentBody === undefined || currentBody === null) {
          delete hopInit.body;
        }
        if (currentDuplex !== undefined) {
          hopInit.duplex = currentDuplex;
        } else {
          delete hopInit.duplex;
        }

        const response = await baseFetch(currentUrl, hopInit);
        if (!REDIRECT_STATUSES.has(response.status)) {
          return response;
        }
        const location = response.headers.get("location");
        if (location === null || location === "") {
          return response;
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return response;
        }
        if (hops >= maxRedirects) {
          await response.body?.cancel().catch(() => {});
          throw new TypeError(`Too many redirects (limit ${maxRedirects})`);
        }
        await response.body?.cancel().catch(() => {});

        const nextHeaders = new Headers(currentHeaders);
        let nextMethod = currentMethod;
        let nextBody: RequestInit["body"] | undefined = currentBody;
        let nextEffectBody: HttpBody.HttpBody = currentEffectBody;
        let nextDuplex = currentDuplex;

        if (
          ((response.status === 301 || response.status === 302) && currentMethod === "POST") ||
          (response.status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD")
        ) {
          nextMethod = "GET";
          nextBody = undefined;
          nextEffectBody = HttpBody.empty;
          nextDuplex = undefined;
          for (const h of BODY_ENTITY_HEADERS) nextHeaders.delete(h);
        } else if (isReadableStreamBody(nextBody)) {
          throw new TypeError("Cannot follow redirect with a ReadableStream body");
        }

        if (nextUrl.origin !== currentUrl.origin) {
          for (const h of CROSS_ORIGIN_STRIP_HEADERS) nextHeaders.delete(h);
        }

        const hopTelemetry = resolveTelemetry(telemetryOrRef);
        const hopPropagation = getPropagationConfig(hopTelemetry);
        const hopStripFields = carrierHeaderNames(hopTelemetry, options.propagatorFields);
        for (const name of hopStripFields) {
          seenStripFields.add(name);
        }
        for (const name of seenStripFields) {
          nextHeaders.delete(name);
        }
        const hopDisabled = isHopTracerDisabled(
          disabledWhen,
          nextMethod,
          nextUrl,
          nextHeaders,
          nextEffectBody,
        );
        if (
          !hopDisabled &&
          canPropagate(hopTelemetry, hopPropagation, nextUrl, predicates) &&
          hopTelemetry !== undefined
        ) {
          try {
            hopTelemetry.propagator.inject(activeCtx, nextHeaders, HEADERS_SETTER);
          } catch {
            for (const name of seenStripFields) {
              nextHeaders.delete(name);
            }
          }
        }

        currentUrl = nextUrl;
        currentMethod = nextMethod;
        currentBody = nextBody;
        currentEffectBody = nextEffectBody;
        currentHeaders = nextHeaders;
        currentDuplex = nextDuplex;
      }
    }

    const finalInit: RequestInit = {
      ...init,
      headers,
      ...(effectiveRedirect === undefined ? {} : { redirect: effectiveRedirect }),
    };
    return baseFetch(input, finalInit);
  }

  return gatedFetch as typeof fetch;
}

function buildHttpClientLayer(
  telemetryOrRef: TelemetrySource,
  options: HttpClientLayerOptions,
  browserDefaultRedirect: RedirectMode | undefined,
): Layer.Layer<HttpClient.HttpClient> {
  return Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const baseClient = yield* HttpClient.HttpClient;
      const buildContext = yield* Effect.context<never>();
      const buildTimeFetch = Context.getOrUndefined(buildContext, FetchHttpClient.Fetch);
      return HttpClient.makeWith(
        (requestEffect) =>
          Effect.flatMap(requestEffect, (request) =>
            Effect.withFiber((fiber) => {
              const merged = Context.merge(buildContext, fiber.context);
              const disabledWhen = Context.get(merged, HttpClient.TracerDisabledWhen);
              const tracerDisabled =
                !Context.get(merged, References.TracerEnabled) ||
                Context.get(merged, Tracer.DisablePropagation) ||
                disabledWhen(request);
              const explicitFiberFetch = Context.getOrUndefined(fiber.context, FetchHttpClient.Fetch);
              const gated = makeGatedFetch(
                telemetryOrRef,
                options,
                browserDefaultRedirect,
                explicitFiberFetch ?? buildTimeFetch,
                tracerDisabled,
                disabledWhen,
                request.body,
              );
              return baseClient
                .execute(request)
                .pipe(
                  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
                  Effect.provideService(
                    HttpClient.TracerDisabledWhen,
                    tracerDisabled ? constTrue : constFalse,
                  ),
                  Effect.provideService(FetchHttpClient.Fetch, gated),
                );
            }),
          ),
        identityPreprocess,
      );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/**
 * Provides an Effect `HttpClient` over `FetchHttpClient` with gated single-carrier propagation:
 *
 * - Disables Effect's built-in `b3` + ungated `traceparent` injection
 *   (`HttpClient.TracerPropagationEnabled = false`) while keeping Effect's `CLIENT` HTTP span.
 * - Uses `PropagationConfig.fetch` (`pristineFetch` on web, `depth`-guarded `untracedFetch` on
 *   bare React Native) so global RUM fetch/XHR patches never emit duplicate spans or headers.
 * - Strips all configured `propagator.fields()` (plus `options.propagatorFields` / W3C defaults)
 *   before injection and on blocked requests.
 * - Applies runtime-explicit redirect handling (`"server"`: hop-by-hop manual validation;
 *   `"browser"`: preserves `"follow"` by default, overridable via `redirect: "error"`;
 *   `"react-native"`: runs over `untracedFetch`).
 */
export function httpClientLayer(
  telemetryOrRef: TelemetrySource,
  options: HttpClientLayerOptions = {},
): Layer.Layer<HttpClient.HttpClient> {
  return buildHttpClientLayer(telemetryOrRef, options, undefined);
}

function stripRequestTraceFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = stripRequestTraceFields(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly _tag?: unknown })._tag === "Request"
  ) {
    const record = value as Record<string, unknown>;
    if (!("traceId" in record) && !("spanId" in record) && !("sampled" in record)) {
      return value;
    }
    const { traceId: _traceId, spanId: _spanId, sampled: _sampled, ...rest } = record;
    return rest;
  }
  return value;
}

/**
 * Wraps an Effect `RpcSerialization` layer so HTTP RPC requests omit `{ traceId, spanId, sampled }`
 * from encoded `Request` envelopes (single or batched arrays) right before wire serialization.
 *
 * Preserves Effect's `HttpClient` spans and batched `RpcClient.batch` `withBatchSpan` links
 * (unlike `Tracer.DisablePropagation`, which turns spans into no-ops).
 */
export function stripHttpRpcSerialization<E, R>(
  serializationLayer: Layer.Layer<RpcSerialization.RpcSerialization, E, R>,
): Layer.Layer<RpcSerialization.RpcSerialization, E, R> {
  return Layer.effect(
    RpcSerialization.RpcSerialization,
    Effect.map(Effect.service(RpcSerialization.RpcSerialization), (base) =>
      RpcSerialization.RpcSerialization.of({
        ...base,
        makeUnsafe: (options) => {
          const parser = base.makeUnsafe(options);
          return {
            decode: parser.decode,
            encode: (value) => parser.encode(stripRequestTraceFields(value)),
          };
        },
      }),
    ),
  ).pipe(Layer.provide(serializationLayer));
}

/** Options for {@link rpcProtocolHttpLayer}. */
export interface RpcProtocolHttpLayerOptions<E = never, R = never> extends HttpClientLayerOptions {
  /** Target HTTP RPC endpoint URL. */
  readonly url: string;
  /** Optional HttpClient transformer (for example, attaching auth headers). */
  readonly transformClient?: <CE, CR>(
    client: HttpClient.HttpClient.With<CE, CR>,
  ) => HttpClient.HttpClient.With<CE, CR>;
  /** Optional HTTP RPC batching configuration. */
  readonly batch?: {
    readonly window: Duration.Input;
    readonly maxSize?: number | undefined;
  };
  /**
   * RPC serialization layer wrapped with {@link stripHttpRpcSerialization}.
   * Defaults to `RpcSerialization.layerNdjson`.
   */
  readonly serialization?: Layer.Layer<RpcSerialization.RpcSerialization, E, R>;
}

/**
 * Convenience layer for Effect HTTP RPC clients enforcing the single-carrier invariant:
 *
 * - Combines {@link httpClientLayer} (with `redirect: "error"` by default on `"browser"` so Effect
 *   HTTP RPC POSTs never carry trace headers across redirects, overridable via `redirect: "follow"`,
 *   and hop-by-hop manual redirect validation on `"server"`)
 * - With {@link stripHttpRpcSerialization} (defaulting to `RpcSerialization.layerNdjson`) so HTTP
 *   RPC request bodies carry no `{ traceId, spanId, sampled }` fields.
 */
export function rpcProtocolHttpLayer<E = never, R = never>(
  telemetryOrRef: TelemetrySource,
  options: RpcProtocolHttpLayerOptions<E, R>,
): Layer.Layer<RpcClient.Protocol, E, R> {
  const { url, transformClient, batch, serialization, ...httpOptions } = options;
  const clientLayerImpl = buildHttpClientLayer(telemetryOrRef, httpOptions, "error");
  const serializationLayer = stripHttpRpcSerialization(
    (serialization ?? RpcSerialization.layerNdjson) as Layer.Layer<RpcSerialization.RpcSerialization, E, R>,
  );
  return RpcClient.layerProtocolHttp({
    url,
    ...(transformClient === undefined ? {} : { transformClient }),
    ...(batch === undefined ? {} : { batch }),
  }).pipe(Layer.provide(Layer.merge(clientLayerImpl, serializationLayer)));
}

/** Options for WebSocket write-time trace gating. */
export interface WebSocketGateOptions {
  /** Optional additional destination gate predicate (ANDed with Telemetry's PropagationConfig). */
  readonly shouldPropagate?: (url: URL) => boolean;
  /** Optional additional ignore predicate (ORed with Telemetry's PropagationConfig). */
  readonly isIgnored?: (url: URL) => boolean;
}

/** Function signature of Effect's `Socket.WebSocketConstructor` service. */
export type WebSocketConstructorFn = Socket.WebSocketConstructor["Service"];

function scrubJsonFrameText(frame: string): string {
  const trimmed = frame.trim();
  if (trimmed === "" || (trimmed[0] !== "{" && trimmed[0] !== "[")) return frame;
  try {
    const parsed: unknown = JSON.parse(frame);
    const stripped = stripRequestTraceFields(parsed);
    return stripped === parsed ? frame : JSON.stringify(stripped);
  } catch {
    return frame;
  }
}

function scrubSocketTextData(data: string): string {
  if (!data.includes("\n")) {
    return scrubJsonFrameText(data);
  }
  const lines = data.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    if (raw === "") continue;
    const hasCr = raw.endsWith("\r");
    const content = hasCr ? raw.slice(0, -1) : raw;
    const scrubbed = scrubJsonFrameText(content);
    if (scrubbed !== content) {
      lines[i] = hasCr ? `${scrubbed}\r` : scrubbed;
      changed = true;
    }
  }
  return changed ? lines.join("\n") : data;
}

function wrapWebSocketLike(
  ws: Socket.WebSocketLike,
  parsedUrl: URL | undefined,
  telemetryOrRef: TelemetrySource,
  predicates: GatePredicates,
): Socket.WebSocketLike {
  const gatedSend = (data: string | Uint8Array<ArrayBuffer>): void => {
    const telemetry = resolveTelemetry(telemetryOrRef);
    const propagation = getPropagationConfig(telemetry);
    const allowed = parsedUrl !== undefined && canPropagate(telemetry, propagation, parsedUrl, predicates);
    if (allowed || typeof data !== "string") {
      ws.send(data);
      return;
    }
    ws.send(scrubSocketTextData(data));
  };

  return new Proxy(ws, {
    get(target, prop) {
      if (prop === "send") return gatedSend;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}

/**
 * Wraps a `Socket.WebSocketConstructor` function so every opened `WebSocketLike` evaluates the
 * telemetry recording and destination gate synchronously at `ws.send()` time (after Effect's
 * `Socket.fromWebSocket` `latch.whenOpen` resumes).
 *
 * When the gate is closed (before setup, pending consent, revoked while opening/reconnecting,
 * killed/safe mode, or disallowed/ignored `ws:`/`wss:` origin), strips `{ traceId, spanId, sampled }`
 * from outbound JSON and NDJSON RPC Request frames right before wire transmission. For binary
 * serializations, pair with {@link gateSocketRpcProtocol}.
 */
export function gateWebSocketConstructor(
  ctor: WebSocketConstructorFn,
  telemetryOrRef: TelemetrySource,
  options: WebSocketGateOptions = {},
): WebSocketConstructorFn {
  const predicates: GatePredicates = {
    shouldPropagate: options.shouldPropagate,
    isIgnored: options.isIgnored,
  };
  return (url, wsOptions) => {
    const ws = ctor(url, wsOptions);
    return wrapWebSocketLike(ws, parseUrlSafe(url), telemetryOrRef, predicates);
  };
}

/** Options for {@link webSocketConstructorLayer}. */
export interface WebSocketConstructorLayerOptions extends WebSocketGateOptions {
  /** Custom underlying WebSocket constructor. Defaults to `globalThis.WebSocket`. */
  readonly webSocketConstructor?: WebSocketConstructorFn;
}

const defaultGlobalWebSocketConstructor: WebSocketConstructorFn = (url, options) => {
  if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
    throw new TypeError("WebSocket client options are not supported by the global WebSocket constructor");
  }
  return new globalThis.WebSocket(url, options) as unknown as Socket.WebSocketLike;
};

/**
 * Drop-in replacement for `Socket.layerWebSocketConstructorGlobal` that enforces write-time
 * propagation gating on every WebSocket RPC frame right before `ws.send()`.
 */
export function webSocketConstructorLayer(
  telemetryOrRef: TelemetrySource,
  options: WebSocketConstructorLayerOptions = {},
): Layer.Layer<Socket.WebSocketConstructor> {
  const base = options.webSocketConstructor ?? defaultGlobalWebSocketConstructor;
  return Layer.succeed(Socket.WebSocketConstructor, gateWebSocketConstructor(base, telemetryOrRef, options));
}

/** Options for {@link gateSocketRpcProtocol}. */
export interface SocketRpcProtocolGateOptions extends WebSocketGateOptions {
  /** Target WebSocket endpoint URL (or lazy getter) evaluated against the destination gate. */
  readonly url: string | URL | (() => string | URL);
}

/**
 * Wraps an Effect `RpcClient.Protocol` layer to gate `{ traceId, spanId, sampled }` at
 * `Protocol.send` before serialization. Use for custom socket protocols or binary RPC
 * serializations (where wire-level JSON/NDJSON scrubbing in `webSocketConstructorLayer` does not
 * inspect binary frames).
 */
export function gateSocketRpcProtocol<E, R>(
  protocolLayer: Layer.Layer<RpcClient.Protocol, E, R>,
  telemetryOrRef: TelemetrySource,
  options: SocketRpcProtocolGateOptions,
): Layer.Layer<RpcClient.Protocol, E, R> {
  const predicates: GatePredicates = {
    shouldPropagate: options.shouldPropagate,
    isIgnored: options.isIgnored,
  };
  return Layer.effect(
    RpcClient.Protocol,
    Effect.map(Effect.service(RpcClient.Protocol), (base) =>
      RpcClient.Protocol.of({
        ...base,
        send: (clientId, request, transferables) => {
          if (request._tag !== "Request") {
            return base.send(clientId, request, transferables);
          }
          const rawUrl = typeof options.url === "function" ? options.url() : options.url;
          const parsedUrl = rawUrl instanceof URL ? rawUrl : parseUrlSafe(rawUrl);
          const telemetry = resolveTelemetry(telemetryOrRef);
          const propagation = getPropagationConfig(telemetry);
          const allowed =
            parsedUrl !== undefined && canPropagate(telemetry, propagation, parsedUrl, predicates);
          const gatedRequest = allowed ? request : (stripRequestTraceFields(request) as typeof request);
          return base.send(clientId, gatedRequest, transferables);
        },
      }),
    ),
  ).pipe(Layer.provide(protocolLayer));
}
