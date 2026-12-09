/**
 * Composable Cloudflare Workers, Durable Object, alarm, scheduled, and Queues tracing primitives.
 *
 * Every span name, kind, and attribute comes from @libo11y/core/edge's single-owner convention
 * builders (OpenTelemetry semconv 1.41.0). All spans emitted by these helpers use the
 * "@libo11y/workers" instrumentation scope.
 */
import { type Carrier, linksFromCarriers, type Telemetry } from "@libo11y/core";
import {
  alarmSpanSpec,
  captureRpcCarrier,
  durableObjectEnrichAttributes,
  durableObjectSpanSpec,
  extractQueueCarrier,
  extractRpcCarrierContext,
  makeRpcCarrierEnvelope,
  queueBatchSpanSpec,
  type SpanSpec,
  scheduledSpanSpec,
  serviceBindingRpcSpanSpec,
  stripRpcCarrierFromArgs,
  validateRpcCarrierSecret,
} from "@libo11y/core/edge";
import {
  type Attributes,
  context,
  type Link,
  propagation,
  type Span,
  SpanKind,
  type SpanOptions,
  SpanStatusCode,
  type TextMapSetter,
  trace,
} from "@opentelemetry/api";
import { VERSION } from "./version.ts";

/** The instrumentation scope of @libo11y/workers spans. */
const SCOPE = "@libo11y/workers";

const HEADERS_SETTER: TextMapSetter<Headers> = {
  set: (carrier, key, value) => {
    carrier.set(key, value);
  },
};

const STUB_PASSTHROUGH_KEYS = new Set([
  "then",
  "catch",
  "finally",
  "toJSON",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "constructor",
  "__proto__",
]);

// Cloudflare Fetcher / WorkerEntrypoint / DurableObjectStub methods that are not user JS RPC
// methods and must never receive an appended RPC carrier envelope even when propagateRpcContext
// is enabled.
const NON_RPC_STUB_METHODS = new Set([
  "fetch",
  "connect",
  "queue",
  "scheduled",
  "tail",
  "email",
  "alarm",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
  "dup",
  "dispose",
]);

/** The fields of a queue MessageBatch the span reads. */
export interface WorkerMessageBatch {
  /** The queue's name: messaging.destination.name. */
  readonly queue: string;
  /** The messages: their count is messaging.batch.message_count. */
  readonly messages: readonly unknown[];
}

/** The fields of a ScheduledController the span reads. */
export interface WorkerScheduledController {
  /** The cron pattern that fired: faas.cron. */
  readonly cron: string;
  /** When the invocation was scheduled, in milliseconds since the epoch: faas.time. */
  readonly scheduledTime: number;
}

/** Common options for composable Workers span helpers. */
export interface TraceSpanOptions {
  /** Explicit telemetry handle. Defaults to the global OpenTelemetry providers. */
  readonly telemetry?: Telemetry;
  /** Additional span attributes merged on top of the convention attributes. */
  readonly attributes?: Attributes;
  /** Additional span links attached to the started span. */
  readonly links?: readonly Link[];
}

/** Options for {@link traceDurableObjectMethod}, {@link traceDurableObjectMethods}, {@link traceRpcMethod}, and {@link traceRpcMethods}. */
export interface TraceRpcMethodOptions extends TraceSpanOptions {
  /**
   * Accept and strip a trailing HMAC-authenticated RPC carrier envelope appended by callers with
   * `propagateRpcContext: true`. Defaults to `false` (arguments pass through untouched). Rollout
   * order: deploy callees with `acceptRpcCarrier: true` first, then enable
   * `propagateRpcContext: true` on callers.
   */
  readonly acceptRpcCarrier?: boolean;
  /**
   * Shared HMAC-SHA256 secret (for example from `env`) used to authenticate inbound RPC carrier
   * envelopes. Required when `acceptRpcCarrier` is `true`. Unsigned or invalid envelopes are
   * ignored and left untouched in the argument list.
   */
  readonly rpcCarrierSecret?: string | Uint8Array;
}

/** Options for {@link traceDurableObjectStub} and {@link traceServiceBinding}. */
export interface TraceStubOptions extends TraceSpanOptions {
  /**
   * Opt in to appending an HMAC-authenticated structured-cloneable trace + W3C baggage carrier
   * envelope to user RPC method calls so callees wrapped with `acceptRpcCarrier: true` inherit
   * the caller's trace and tenant context. Defaults to `false` (arguments pass through unchanged).
   * Never appended to `fetch`, `connect`, `queue`, `scheduled`, or other non-RPC methods.
   */
  readonly propagateRpcContext?: boolean;
  /**
   * Shared HMAC-SHA256 secret (for example from `env`) used to sign outbound RPC carrier
   * envelopes. Required when `propagateRpcContext` is `true`.
   */
  readonly rpcCarrierSecret?: string | Uint8Array;
}

/** Options for {@link traceAlarm}. */
export interface TraceAlarmOptions extends TraceSpanOptions {
  /** Optional detached Carriers (e.g. from drained outbox rows) attached as deduplicated span links. */
  readonly carriers?: Iterable<Carrier | null | undefined>;
}

/** Options for {@link traceScheduled}. */
export interface TraceScheduledOptions extends TraceSpanOptions {
  /** Optional logical job name; defaults to the cron expression when omitted. */
  readonly job?: string;
  /** Optional Unix timestamp in milliseconds for faas.time. */
  readonly scheduledTime?: number;
}

/** Options for {@link traceQueueBatch}. */
export interface TraceQueueBatchOptions extends TraceSpanOptions {
  /** Property name carrying the serialized Carrier in message bodies. Defaults to "_o11y". */
  readonly carrierField?: string;
  /** Additional detached Carriers attached as deduplicated span links alongside extracted ones. */
  readonly carriers?: Iterable<Carrier | null | undefined>;
  /** Explicit message count when passing a queue name string instead of a WorkerMessageBatch. */
  readonly messageCount?: number;
}

function errorType(err: unknown): string {
  if (err instanceof Error && err.name !== "") return err.name;
  return "_OTHER";
}

function failSpan(span: Span, err: unknown): void {
  try {
    if (err instanceof Error) span.recordException(err);
    else span.recordException(String(err));
    span.setAttribute("error.type", errorType(err));
    span.setStatus({ code: SpanStatusCode.ERROR });
  } catch {
    // A span that cannot record changes nothing the caller sees.
  }
}

function safeEnd(span: Span): void {
  try {
    span.end();
  } catch {
    // Telemetry never fails the caller.
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function mergeLinks(
  carriers: Iterable<Carrier | null | undefined> | undefined,
  extraLinks: readonly Link[] | undefined,
): Link[] | undefined {
  const links: Link[] = carriers === undefined ? [] : linksFromCarriers(carriers);
  if (extraLinks !== undefined && extraLinks.length > 0) {
    const seen = new Set(links.map((l) => `${l.context.traceId}:${l.context.spanId}`));
    for (const link of extraLinks) {
      const key = `${link.context.traceId}:${link.context.spanId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push(link);
    }
  }
  return links.length > 0 ? links : undefined;
}

function runWithSpec<R>(
  spec: SpanSpec,
  fn: (span: Span) => R,
  options: TraceSpanOptions | undefined,
  extra: { readonly root?: boolean; readonly links?: readonly Link[] | undefined } = {},
): R {
  let start: ((run: (span: Span) => R) => R) | undefined;
  try {
    const tp = options?.telemetry?.tracerProvider ?? trace.getTracerProvider();
    const tracer = tp.getTracer(SCOPE, VERSION);
    const attributes: Attributes =
      options?.attributes === undefined ? spec.attributes : { ...spec.attributes, ...options.attributes };
    const spanOptions: SpanOptions = {
      kind: spec.kind,
      attributes,
      ...(extra.root === true ? { root: true } : {}),
      ...(extra.links !== undefined && extra.links.length > 0 ? { links: [...extra.links] } : {}),
    };
    start = (run) => tracer.startActiveSpan(spec.name, spanOptions, run);
  } catch {
    start = undefined;
  }
  if (start === undefined) {
    return fn(
      trace.wrapSpanContext({
        traceId: "00000000000000000000000000000000",
        spanId: "0000000000000000",
        traceFlags: 0,
      }),
    );
  }
  return start((span) => {
    let result: R;
    try {
      result = fn(span);
    } catch (err) {
      failSpan(span, err);
      safeEnd(span);
      throw err;
    }
    if (isThenable(result)) {
      return Promise.resolve(result).then(
        (value) => {
          safeEnd(span);
          return value;
        },
        (err: unknown) => {
          failSpan(span, err);
          safeEnd(span);
          throw err;
        },
      ) as R;
    }
    safeEnd(span);
    return result;
  });
}

function carrierFromQueueMessage(message: unknown, field: string | undefined): Carrier | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const opts = field === undefined ? undefined : { field };
  const body = (message as { readonly body?: unknown }).body;
  if (body !== undefined) {
    const fromBody = extractQueueCarrier(body, opts);
    if (fromBody !== undefined) return fromBody;
  }
  return extractQueueCarrier(message, opts);
}

/**
 * Enriches an existing span inside a Durable Object with `o11y.durable_object.class` without
 * opening a duplicate span. Safe no-op when span is undefined.
 */
export function enrichDurableObjectSpan(span: Span | undefined, className: string): void {
  if (span === undefined) return;
  try {
    span.setAttributes(durableObjectEnrichAttributes(className));
  } catch {
    // Telemetry never fails the caller.
  }
}

/**
 * Wraps a Durable Object server-side method in a semconv 1.41.0 SERVER span named
 * `"<className>/<method>"` with `rpc.system.name = "cloudflare_durable_object"`,
 * `rpc.method = "<className>/<method>"`, and `o11y.durable_object.class = className`.
 *
 * When `options.acceptRpcCarrier` is `true` (with a shared `options.rpcCarrierSecret`), any
 * trailing HMAC-verified RPC carrier envelope is stripped from `args` and its trace context and
 * W3C baggage (including `tenantAttribute`) are restored before starting the SERVER span.
 * Unsigned or invalid envelopes are ignored and left untouched in `args`.
 */
export function traceDurableObjectMethod<This, Args extends unknown[], R>(
  className: string,
  method: string,
  fn: (this: This, ...args: Args) => R,
  options?: TraceRpcMethodOptions,
): (this: This, ...args: Args) => R {
  const spec = durableObjectSpanSpec(className, method, SpanKind.SERVER);
  const links = mergeLinks(undefined, options?.links);
  const secret =
    options?.acceptRpcCarrier === true
      ? validateRpcCarrierSecret(options.rpcCarrierSecret, "acceptRpcCarrier requires rpcCarrierSecret")
      : undefined;
  const binding = { target: className, method };
  return function (this: This, ...args: Args): R {
    if (secret !== undefined) {
      const { args: cleanArgs, carrier } = stripRpcCarrierFromArgs(args, secret, binding);
      if (carrier !== undefined) {
        const parentCtx = extractRpcCarrierContext(carrier, options?.telemetry);
        return context.with(parentCtx, () =>
          runWithSpec(spec, () => fn.apply(this, cleanArgs as Args), options, { links }),
        );
      }
      return runWithSpec(spec, () => fn.apply(this, cleanArgs as Args), options, { links });
    }
    return runWithSpec(spec, () => fn.apply(this, args), options, { links });
  };
}

/**
 * Wraps every own enumerable function property on `methods` with {@link traceDurableObjectMethod},
 * passing non-function properties through unchanged.
 */
export function traceDurableObjectMethods<T extends object>(
  className: string,
  methods: T,
  options?: TraceRpcMethodOptions,
): T {
  if (options?.acceptRpcCarrier === true) {
    validateRpcCarrierSecret(options.rpcCarrierSecret, "acceptRpcCarrier requires rpcCarrierSecret");
  }
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(methods)) {
    wrapped[key] =
      typeof value === "function"
        ? traceDurableObjectMethod(className, key, value as (...args: unknown[]) => unknown, options)
        : value;
  }
  return wrapped as T;
}

/**
 * Runs a caller-side Durable Object invocation inside a semconv 1.41.0 CLIENT span named
 * `"<className>/<method>"` with `rpc.system.name = "cloudflare_durable_object"`,
 * `rpc.method = "<className>/<method>"`, and `o11y.durable_object.class = className`.
 */
export function traceDurableObjectCall<R>(
  className: string,
  method: string,
  fn: (span: Span) => R,
  options?: TraceSpanOptions,
): R {
  const spec = durableObjectSpanSpec(className, method, SpanKind.CLIENT);
  const links = mergeLinks(undefined, options?.links);
  return runWithSpec(spec, fn, options, { links });
}

function wrapRpcStubProxy<T extends object>(
  targetName: string,
  stub: T,
  specFor: (method: string) => SpanSpec,
  options?: TraceStubOptions,
): T {
  const secret =
    options?.propagateRpcContext === true
      ? validateRpcCarrierSecret(options.rpcCarrierSecret, "propagateRpcContext requires rpcCarrierSecret")
      : undefined;
  const cache = new Map<
    string,
    { readonly raw: (...args: unknown[]) => unknown; readonly wrapped: (...args: unknown[]) => unknown }
  >();
  return new Proxy(stub, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof prop !== "string" || STUB_PASSTHROUGH_KEYS.has(prop) || typeof value !== "function") {
        return value;
      }
      const raw = value as (...args: unknown[]) => unknown;
      const cached = cache.get(prop);
      if (cached !== undefined && cached.raw === raw) return cached.wrapped;

      const spec = specFor(prop);
      const links = mergeLinks(undefined, options?.links);
      const allowRpcEnvelope = secret !== undefined && !NON_RPC_STUB_METHODS.has(prop);
      const binding = { target: targetName, method: prop };
      const wrapped =
        prop === "fetch"
          ? (...args: unknown[]): unknown =>
              runWithSpec(
                spec,
                () => {
                  const first = args[0];
                  if (first instanceof Request || typeof first === "string" || first instanceof URL) {
                    const req =
                      first instanceof Request
                        ? new Request(first, args[1] as RequestInit | undefined)
                        : new Request(String(first), args[1] as RequestInit | undefined);
                    try {
                      const propImpl = options?.telemetry?.propagator ?? propagation;
                      propImpl.inject(context.active(), req.headers, HEADERS_SETTER);
                    } catch {
                      // Propagation failure never breaks the fetch call.
                    }
                    return Reflect.apply(raw, target, [req]);
                  }
                  return Reflect.apply(raw, target, args);
                },
                options,
                { links },
              )
          : (...args: unknown[]): unknown =>
              runWithSpec(
                spec,
                () => {
                  if (allowRpcEnvelope) {
                    const carrier = captureRpcCarrier(options?.telemetry);
                    if (carrier !== undefined) {
                      return Reflect.apply(raw, target, [
                        ...args,
                        makeRpcCarrierEnvelope(carrier, secret, binding),
                      ]);
                    }
                  }
                  return Reflect.apply(raw, target, args);
                },
                options,
                { links },
              );

      cache.set(prop, { raw, wrapped });
      return wrapped;
    },
  });
}

/**
 * Wraps a Cloudflare Durable Object stub in a Proxy that traces every method invocation with a
 * semconv 1.41.0 CLIENT span. Calls to `stub.fetch(...)` inject the active trace context and W3C
 * baggage into the forwarded Request headers. RPC method calls leave arguments untouched by
 * default; set `propagateRpcContext: true` with a shared `rpcCarrierSecret` (at least 32 UTF-8
 * bytes, after deploying callees with `acceptRpcCarrier: true`) to append an HMAC-authenticated
 * carrier envelope bound to `(className, method)`.
 *
 * Note: Promise-based RPC pipelining (such as `stub.getService().doWork()`) is not preserved
 * through this Proxy wrapper because awaited calls are wrapped in standard Promises. For
 * pipelined RPC calls, wrap the final awaited invocation with {@link traceDurableObjectCall}.
 */
export function traceDurableObjectStub<T extends object>(
  className: string,
  stub: T,
  options?: TraceStubOptions,
): T {
  return wrapRpcStubProxy(
    className,
    stub,
    (method) => durableObjectSpanSpec(className, method, SpanKind.CLIENT),
    options,
  );
}

/**
 * Wraps a Cloudflare Workers Service Binding (`Fetcher` or `WorkerEntrypoint` RPC stub) in a Proxy
 * that traces every invocation with a semconv 1.41.0 CLIENT span (`"<serviceName>/<method>"`).
 * Calls to `binding.fetch(...)` inject trace context and W3C baggage into Request headers. User
 * RPC methods leave arguments untouched by default; opt in with `propagateRpcContext: true` and
 * `rpcCarrierSecret` (at least 32 UTF-8 bytes, after callees deploy `acceptRpcCarrier: true`).
 * Non-RPC methods (`fetch`, `connect`, `queue`, `scheduled`, `tail`, `email`, `alarm`, `dup`,
 * `dispose`) never receive an RPC carrier envelope.
 */
export function traceServiceBinding<T extends object>(
  serviceName: string,
  binding: T,
  options?: TraceStubOptions,
): T {
  return wrapRpcStubProxy(
    serviceName,
    binding,
    (method) => serviceBindingRpcSpanSpec(serviceName, method, SpanKind.CLIENT),
    options,
  );
}

/**
 * Wraps a Cloudflare Workers `WorkerEntrypoint` server-side RPC method in a semconv 1.41.0 SERVER
 * span named `"<serviceName>/<method>"` with `rpc.system.name = "cloudflare_workers_rpc"`.
 * When `options.acceptRpcCarrier` is `true` (with `options.rpcCarrierSecret`, at least 32 UTF-8
 * bytes), strips and restores HMAC-verified RPC carrier envelopes bound to `(serviceName, method)`.
 * Unsigned, cross-method replayed, or invalid envelopes are ignored and left untouched in `args`.
 */
export function traceRpcMethod<This, Args extends unknown[], R>(
  serviceName: string,
  method: string,
  fn: (this: This, ...args: Args) => R,
  options?: TraceRpcMethodOptions,
): (this: This, ...args: Args) => R {
  const spec = serviceBindingRpcSpanSpec(serviceName, method, SpanKind.SERVER);
  const links = mergeLinks(undefined, options?.links);
  const secret =
    options?.acceptRpcCarrier === true
      ? validateRpcCarrierSecret(options.rpcCarrierSecret, "acceptRpcCarrier requires rpcCarrierSecret")
      : undefined;
  const binding = { target: serviceName, method };
  return function (this: This, ...args: Args): R {
    if (secret !== undefined) {
      const { args: cleanArgs, carrier } = stripRpcCarrierFromArgs(args, secret, binding);
      if (carrier !== undefined) {
        const parentCtx = extractRpcCarrierContext(carrier, options?.telemetry);
        return context.with(parentCtx, () =>
          runWithSpec(spec, () => fn.apply(this, cleanArgs as Args), options, { links }),
        );
      }
      return runWithSpec(spec, () => fn.apply(this, cleanArgs as Args), options, { links });
    }
    return runWithSpec(spec, () => fn.apply(this, args), options, { links });
  };
}

/**
 * Wraps every own enumerable function property on `methods` with {@link traceRpcMethod}, passing
 * non-function properties through unchanged.
 */
export function traceRpcMethods<T extends object>(
  serviceName: string,
  methods: T,
  options?: TraceRpcMethodOptions,
): T {
  if (options?.acceptRpcCarrier === true) {
    validateRpcCarrierSecret(options.rpcCarrierSecret, "acceptRpcCarrier requires rpcCarrierSecret");
  }
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(methods)) {
    wrapped[key] =
      typeof value === "function"
        ? traceRpcMethod(serviceName, key, value as (...args: unknown[]) => unknown, options)
        : value;
  }
  return wrapped as T;
}

/**
 * Runs a Durable Object alarm handler inside a root SERVER span (`"<className> alarm <callbackName>"`)
 * with `o11y.durable_object.class`, `faas.trigger = "timer"`, and deduplicated span links from any
 * supplied detached Carriers.
 */
export function traceAlarm<R>(
  className: string,
  callbackName: string,
  fn: (span: Span) => R,
  options?: TraceAlarmOptions,
): R {
  const spec = alarmSpanSpec(className, callbackName);
  const links = mergeLinks(options?.carriers, options?.links);
  return runWithSpec(spec, fn, options, { root: true, links });
}

/**
 * Runs a Cloudflare Workers scheduled/cron handler inside a root SERVER span
 * (`"scheduled <job|cron>"`) with `faas.trigger = "timer"`, `faas.cron`, and `faas.time`.
 */
export function traceScheduled<R>(
  cron: string | WorkerScheduledController,
  fn: (span: Span) => R,
  options?: TraceScheduledOptions,
): R {
  const cronExpr = typeof cron === "string" ? cron : cron.cron;
  const scheduledTime = options?.scheduledTime ?? (typeof cron === "string" ? undefined : cron.scheduledTime);
  const spec = scheduledSpanSpec(cronExpr, {
    ...(options?.job === undefined ? {} : { job: options.job }),
    ...(scheduledTime === undefined ? {} : { scheduledTime }),
  });
  const links = mergeLinks(undefined, options?.links);
  return runWithSpec(spec, fn, options, { root: true, links });
}

/**
 * Runs a Cloudflare Queues batch consumer inside a root CONSUMER span (`"process <queue>"`)
 * with semconv 1.41.0 messaging attributes, automatically extracting detached `_o11y` Carriers
 * from batch messages and attaching deduplicated span links back to the originating operations.
 */
export function traceQueueBatch<R>(
  batch: WorkerMessageBatch | string,
  fn: (span: Span) => R,
  options?: TraceQueueBatchOptions,
): R {
  const queue = typeof batch === "string" ? batch : batch.queue;
  const messageCount =
    options?.messageCount ?? (typeof batch === "string" ? undefined : batch.messages.length);
  const extracted: Carrier[] = [];
  if (typeof batch !== "string") {
    for (const msg of batch.messages) {
      const c = carrierFromQueueMessage(msg, options?.carrierField);
      if (c !== undefined) extracted.push(c);
    }
  }
  if (options?.carriers !== undefined) {
    for (const c of options.carriers) {
      if (c !== undefined && c !== null) extracted.push(c);
    }
  }
  const spec = queueBatchSpanSpec(queue, messageCount);
  const links = mergeLinks(extracted, options?.links);
  return runWithSpec(spec, fn, options, { root: true, links });
}
