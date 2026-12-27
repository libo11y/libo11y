/**
 * Server and Cloudflare Workers Effect 4 combinators built directly on `@libo11y/core` detached
 * context (`Carrier`) and `@libo11y/core/edge` single-owner Workers, Durable Object, alarm,
 * scheduled, and Queues span specifications and queue carrier codec.
 *
 * Every combinator preserves Effect and Stream types (including dual Effect/Stream Durable Object
 * stubs) and emits spans through Effect's Tracer (scope "effect" via OtelTracer).
 */
import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import {
  type Carrier,
  captureContext as coreCaptureContext,
  linksFromCarriers,
  startLinkedSpan,
  type Telemetry,
} from "@libo11y/core";
import {
  alarmSpanSpec,
  DEFAULT_CARRIER_FIELD,
  durableObjectEnrichAttributes,
  durableObjectSpanSpec,
  extractQueueCarrier,
  queueBatchSpanSpec,
  type ScheduledSpanOptions,
  type SpanSpec,
  scheduledSpanSpec,
} from "@libo11y/core/edge";
import {
  extractRpcContext,
  getBaggageAttributes,
  injectRpcContext,
  NON_RPC_METHODS,
  setBaggageEntries,
  stripBaggageFromContext,
  takeRpcContext,
} from "@libo11y/core/internal";
import {
  type Baggage,
  INVALID_SPAN_CONTEXT,
  isSpanContextValid,
  type Context as OtelContext,
  type Link as OtelLink,
  SpanKind as OtelSpanKind,
  context as otelContext,
  propagation as otelPropagation,
  trace as otelTrace,
  ROOT_CONTEXT,
} from "@opentelemetry/api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { dual } from "effect/Function";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { Libo11yTelemetry } from "./layer.ts";
import { contextOfSpan, getPropagatedSpan } from "./span-context.ts";

/** One detached Carrier or an iterable of Carriers (nullish entries are ignored). */
export type CarrierInput = Carrier | null | undefined | Iterable<Carrier | null | undefined>;

function isCarrierIterable(input: CarrierInput): input is Iterable<Carrier | null | undefined> {
  return input !== null && input !== undefined && typeof input === "object" && Symbol.iterator in input;
}

function normalizeCarriers(input: CarrierInput): readonly (Carrier | null | undefined)[] {
  if (input === null || input === undefined) return [];
  return isCarrierIterable(input) ? [...input] : [input];
}

function toEffectSpanKind(kind: OtelSpanKind): Tracer.SpanKind {
  switch (kind) {
    case OtelSpanKind.CLIENT:
      return "client";
    case OtelSpanKind.SERVER:
      return "server";
    case OtelSpanKind.PRODUCER:
      return "producer";
    case OtelSpanKind.CONSUMER:
      return "consumer";
    default:
      return "internal";
  }
}

function toEffectSpanLinks(links: readonly OtelLink[]): Tracer.SpanLink[] {
  return links.map((link) => ({
    span: OtelTracer.makeExternalSpan({
      traceId: link.context.traceId,
      spanId: link.context.spanId,
      traceFlags: link.context.traceFlags,
      ...(link.context.traceState === undefined ? {} : { traceState: link.context.traceState }),
    }),
    attributes: (link.attributes ?? {}) as Readonly<Record<string, unknown>>,
  }));
}

function specToSpanOptions(
  spec: SpanSpec,
  extra?: {
    readonly root?: boolean;
    readonly links?: readonly Tracer.SpanLink[];
    readonly attributes?: Readonly<Record<string, unknown>>;
  },
): Tracer.SpanOptionsNoTrace {
  return {
    kind: toEffectSpanKind(spec.kind),
    attributes: {
      ...(spec.attributes as Record<string, unknown>),
      ...(extra?.attributes ?? {}),
    },
    ...(extra?.root === undefined ? {} : { root: extra.root }),
    ...(extra?.links !== undefined && extra.links.length > 0 ? { links: extra.links } : {}),
  };
}

// Inert Telemetry passed to @libo11y/core's startLinkedSpan strictly to reuse core's exact
// Go-compatible W3C baggage parsing and caller-baggage merge rules without creating a real span.
const BAGGAGE_MERGE_TELEMETRY = {
  tracerProvider: {
    getTracer: () => ({
      startSpan: () => otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT),
    }),
  },
} as unknown as Telemetry;

function mergeCarrierBaggage(
  carriers: readonly (Carrier | null | undefined)[],
  allowlisted: readonly string[],
): { readonly baggage: Baggage | undefined; readonly conflicts: readonly string[] } {
  const present = carriers.filter(
    (c): c is Carrier =>
      c !== null &&
      c !== undefined &&
      (c.traceparent !== "" || (c.baggage !== undefined && c.baggage !== "")),
  );
  let hasCarrierBaggage = false;
  for (const c of present) {
    if (c.baggage !== undefined && c.baggage !== "") {
      hasCarrierBaggage = true;
      break;
    }
  }
  if (!hasCarrierBaggage) return { baggage: undefined, conflicts: [] };

  let ctx = otelContext.active();
  // The values each allowlisted key takes across carriers ("" for a carrier without it).
  const seen = new Map<string, Set<string>>();
  const compare = allowlisted.length > 0 && present.length > 1;
  for (const c of present) {
    if (compare) {
      const single =
        c.baggage !== undefined && c.baggage !== ""
          ? otelPropagation.getBaggage(
              startLinkedSpan(BAGGAGE_MERGE_TELEMETRY, c, "baggage", { context: ROOT_CONTEXT }).context,
            )
          : undefined;
      for (const key of allowlisted) {
        let values = seen.get(key);
        if (values === undefined) {
          values = new Set();
          seen.set(key, values);
        }
        values.add(single?.getEntry(key)?.value ?? "");
      }
    }
    if (c.baggage === undefined || c.baggage === "") continue;
    ctx = startLinkedSpan(BAGGAGE_MERGE_TELEMETRY, c, "baggage", { context: ctx }).context;
  }

  let merged = otelPropagation.getBaggage(ctx);
  const conflicts = [...seen].filter(([, values]) => values.size > 1).map(([key]) => key);
  for (const key of conflicts) merged = merged?.removeEntry(key);
  return { baggage: merged, conflicts };
}

/**
 * Changes the baggage of an OpenTelemetry context. The wrapped tracer calls it once per context and
 * keeps the result, so it must depend on nothing but the context it is given, and applying it to its
 * own result must change nothing.
 */
type OtelContextTransform = (ctx: OtelContext) => OtelContext;

/** How many results a wrapped tracer keeps before it starts again. */
const MAX_APPLIED = 64;

const tracerTransformState = new WeakMap<
  Tracer.Tracer,
  { readonly root: Tracer.Tracer; readonly transforms: readonly OtelContextTransform[] }
>();

/**
 * A tracer that runs everything under base with transform applied to the active OpenTelemetry
 * context. Wrapping an already wrapped tracer replays its transforms first, so the innermost scope
 * wins.
 *
 * Effect calls the context hook for every primitive a fiber evaluates, so the result is kept for
 * each context a step starts from. Those are few, because a fiber's steps all start from the context
 * it was started or resumed in. The keys are weak, so a tracer that outlives a request does not keep
 * the request's context.
 *
 * A result can be where later work starts, and then keeps the next result alive, and so on. So a
 * result stands for itself, which ends that chain within one tracer, and the results are dropped
 * after MAX_APPLIED, which ends it between tracers that start work in each other's contexts.
 */
function wrapTracerWithContextTransform(base: Tracer.Tracer, transform: OtelContextTransform): Tracer.Tracer {
  const existing = tracerTransformState.get(base);
  const root = existing?.root ?? base;
  const transforms = [...(existing?.transforms ?? []), transform];
  let applied = new WeakMap<OtelContext, OtelContext>();
  let count = 0;
  const applyAll = (ctx: OtelContext): OtelContext => {
    const known = applied.get(ctx);
    if (known !== undefined) return known;
    let next = ctx;
    for (const fn of transforms) next = fn(next);
    if (++count > MAX_APPLIED) {
      applied = new WeakMap();
      count = 1;
    }
    applied.set(ctx, next);
    applied.set(next, next);
    return next;
  };
  const wrapped = Tracer.make({
    span: (options) => otelContext.with(applyAll(otelContext.active()), () => root.span(options)),
    context(primitive, fiber) {
      const next = applyAll(otelContext.active());
      return otelContext.with(next, () =>
        root.context !== undefined
          ? root.context(primitive, fiber)
          : primitive["~effect/Effect/evaluate"](fiber),
      );
    },
  });
  tracerTransformState.set(wrapped, { root, transforms });
  return wrapped;
}

function wrapTracerWithBaggage(base: Tracer.Tracer, baggage: Baggage): Tracer.Tracer {
  return wrapTracerWithContextTransform(base, (ctx) => otelPropagation.setBaggage(ctx, baggage));
}

function runWithBaggage<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  entries: Readonly<Record<string, string | undefined>>,
): Effect.Effect<A, E, R> {
  return Effect.suspend(() =>
    Effect.withFiber((fiber) => {
      const baseTracer = fiber.getRef(Tracer.Tracer);
      // A copy, so that a caller changing the object cannot give one scope two sets of entries.
      const own = { ...entries };
      const wrappedTracer = wrapTracerWithContextTransform(baseTracer, (ctx) => setBaggageEntries(ctx, own));
      return Effect.provideService(effect, Tracer.Tracer, wrappedTracer);
    }),
  );
}

/**
 * Runs an Effect with entries set in the W3C baggage of its OpenTelemetry context, across async
 * boundaries and forked child fibers. An entry whose value is undefined or the empty string removes
 * that key within the effect. The entries are read once, when the effect starts. The configured
 * propagator sends the baggage on outbound calls and in detached `Carrier`s, and every key listed in
 * `baggageAttributes` is copied onto the Effect spans, log records, and metric data points recorded
 * inside. Supports pipeable (`effect.pipe(withBaggage(entries))`) and data-first
 * (`withBaggage(effect, entries)`) forms.
 */
export const withBaggage: {
  (
    entries: Readonly<Record<string, string | undefined>>,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    entries: Readonly<Record<string, string | undefined>>,
  ): Effect.Effect<A, E, R>;
} = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    entries: Readonly<Record<string, string | undefined>>,
  ): Effect.Effect<A, E, R> => runWithBaggage(effect, entries),
);

/** Reads the value of one W3C baggage entry on the current Effect fiber, or undefined when unset. */
export function getBaggageValue(key: string): Effect.Effect<string | undefined> {
  return Effect.sync(() => {
    const value = otelPropagation.getBaggage(otelContext.active())?.getEntry(key)?.value;
    return value === undefined || value === "" ? undefined : value;
  });
}

/**
 * Runs an Effect with the baggage entry key set to tenant. A thin helper over `withBaggage` for the
 * common case of one tenant key: `effect.pipe(withTenant("app.tenant", "org_123"))` equals
 * `effect.pipe(withBaggage({ "app.tenant": "org_123" }))`. Supports pipeable
 * (`withTenant(key, tenant)`) and data-first (`withTenant(effect, key, tenant)`) forms.
 */
export const withTenant: {
  (
    key: string,
    tenant: string | undefined,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, key: string, tenant: string | undefined): Effect.Effect<A, E, R>;
} = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    key: string,
    tenant: string | undefined,
  ): Effect.Effect<A, E, R> => runWithBaggage(effect, { [key]: tenant }),
);

/** Reads the active value of the baggage entry key, as `getBaggageValue(key)` does. */
export function currentTenant(key: string): Effect.Effect<string | undefined> {
  return getBaggageValue(key);
}

function withRpcContextEffect<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  name: string,
  options: Tracer.SpanOptionsNoTrace,
  carrier: Readonly<Record<string, string>> | undefined,
): Effect.Effect<A, E, R> {
  if (carrier === undefined) return Effect.withSpan(effect, name, options);
  return Effect.withFiber((fiber) => {
    const telemetry = Context.getOrUndefined(fiber.context, Libo11yTelemetry);
    const extracted = extractRpcContext(carrier, telemetry, otelContext.active());
    const parentSc = otelTrace.getSpanContext(extracted);
    const spanOptions: Tracer.SpanOptionsNoTrace =
      parentSc !== undefined && isSpanContextValid(parentSc)
        ? {
            ...options,
            parent: OtelTracer.makeExternalSpan({
              traceId: parentSc.traceId,
              spanId: parentSc.spanId,
              traceFlags: parentSc.traceFlags,
              ...(parentSc.traceState === undefined ? {} : { traceState: parentSc.traceState }),
            }),
          }
        : options;
    const traced = Effect.withSpan(effect, name, spanOptions);
    const baggage = otelPropagation.getBaggage(extracted);
    if (baggage === undefined) return traced;
    const baseTracer = fiber.getRef(Tracer.Tracer);
    return Effect.provideService(traced, Tracer.Tracer, wrapTracerWithBaggage(baseTracer, baggage));
  });
}

function withRpcContextStream<A, E, R>(
  stream: Stream.Stream<A, E, R>,
  name: string,
  options: Tracer.SpanOptionsNoTrace,
  carrier: Readonly<Record<string, string>> | undefined,
): Stream.Stream<A, E, R> {
  if (carrier === undefined) return Stream.withSpan(stream, name, options);
  return Stream.unwrap(
    Effect.withFiber((fiber) => {
      const telemetry = Context.getOrUndefined(fiber.context, Libo11yTelemetry);
      const extracted = extractRpcContext(carrier, telemetry, otelContext.active());
      const parentSc = otelTrace.getSpanContext(extracted);
      const spanOptions: Tracer.SpanOptionsNoTrace =
        parentSc !== undefined && isSpanContextValid(parentSc)
          ? {
              ...options,
              parent: OtelTracer.makeExternalSpan({
                traceId: parentSc.traceId,
                spanId: parentSc.spanId,
                traceFlags: parentSc.traceFlags,
                ...(parentSc.traceState === undefined ? {} : { traceState: parentSc.traceState }),
              }),
            }
          : options;
      const traced = Stream.withSpan(stream, name, spanOptions);
      const baggage = otelPropagation.getBaggage(extracted);
      if (baggage === undefined) return Effect.succeed(traced);
      const baseTracer = fiber.getRef(Tracer.Tracer);
      return Effect.succeed(
        Stream.provideService(traced, Tracer.Tracer, wrapTracerWithBaggage(baseTracer, baggage)),
      );
    }),
  );
}

function applySpanToValue(
  value: unknown,
  name: string,
  options: Tracer.SpanOptionsNoTrace,
  carrier?: Readonly<Record<string, string>>,
): unknown {
  const isEff = Effect.isEffect(value);
  const isStr = Stream.isStream(value);
  if (isEff && isStr) {
    const tracedEffect = withRpcContextEffect(value, name, options, carrier);
    const tracedStream = withRpcContextStream(value, name, options, carrier);
    return Object.assign(tracedEffect, {
      [Stream.TypeId]: tracedStream[Stream.TypeId],
      channel: tracedStream.channel,
    });
  }
  if (isEff) return withRpcContextEffect(value, name, options, carrier);
  if (isStr) return withRpcContextStream(value, name, options, carrier);
  return value;
}

function annotateValue(value: unknown, attrs: Readonly<Record<string, unknown>>): unknown {
  const isEff = Effect.isEffect(value);
  const isStr = Stream.isStream(value);
  if (isEff && isStr) {
    const annotatedEffect = Effect.annotateCurrentSpan(attrs).pipe(Effect.andThen(value));
    const annotatedStream = Stream.unwrap(Effect.annotateCurrentSpan(attrs).pipe(Effect.as(value)));
    return Object.assign(annotatedEffect, {
      [Stream.TypeId]: annotatedStream[Stream.TypeId],
      channel: annotatedStream.channel,
    });
  }
  if (isEff) return Effect.annotateCurrentSpan(attrs).pipe(Effect.andThen(value));
  if (isStr) return Stream.unwrap(Effect.annotateCurrentSpan(attrs).pipe(Effect.as(value)));
  return value;
}

/**
 * Captures the active Effect fiber's propagated OpenTelemetry span context and egress-filtered
 * baggage (using `Libo11yTelemetry` when present in context) into a detached `@libo11y/core`
 * `Carrier`. Returns `ZERO_CARRIER` when no valid span is active or telemetry is disabled.
 */
export const captureContext: Effect.Effect<Carrier> = Effect.withFiber((fiber) =>
  Effect.sync(() => {
    const telemetry = Context.getOrUndefined(fiber.context, Libo11yTelemetry);
    let ctx = otelContext.active();
    const span = getPropagatedSpan(Context.getOrUndefined(fiber.context, Tracer.ParentSpan));
    if (span !== undefined) {
      ctx = contextOfSpan(span, ctx);
    }
    return coreCaptureContext(telemetry, ctx);
  }),
);

/**
 * Attaches deduplicated OpenTelemetry span links from detached carriers onto the current active
 * Effect span (a no-op when no span is active or no carriers contain valid span contexts).
 */
export function linkCarriers(carriers: CarrierInput): Effect.Effect<void> {
  return Effect.gen(function* () {
    const otelLinks = linksFromCarriers(normalizeCarriers(carriers));
    if (otelLinks.length === 0) return;
    const current = yield* Effect.option(Effect.currentSpan);
    if (Option.isSome(current)) {
      current.value.addLinks(toEffectSpanLinks(otelLinks));
    }
  });
}

/** Options for {@link withLinkedContext}. */
export type LinkedContextOptions = Omit<Tracer.SpanOptionsNoTrace, "root">;

/**
 * Runs an Effect inside a new root span linked to one or more detached `@libo11y/core` `Carrier`s,
 * preserving caller ambient baggage while merging carrier baggage (carrier keys overwrite matching
 * caller keys). When multiple Carriers disagree on a key listed in `baggageAttributes`, that entry
 * is dropped rather than letting the last carrier win; batch consumers whose messages carry
 * different values should wrap per-message work with `withBaggage`.
 */
export const withLinkedContext: {
  (
    carrier: CarrierInput,
    name: string,
    options?: LinkedContextOptions,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    carrier: CarrierInput,
    name: string,
    options?: LinkedContextOptions,
  ): Effect.Effect<A, E, R>;
} = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    carrier: CarrierInput,
    name: string,
    options?: LinkedContextOptions,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() =>
      Effect.withFiber((fiber) => {
        const telemetry = Context.getOrUndefined(fiber.context, Libo11yTelemetry);
        const allowlisted = getBaggageAttributes(telemetry);
        const carriers = normalizeCarriers(carrier);
        const carrierLinks = toEffectSpanLinks(linksFromCarriers(carriers));
        const allLinks = [...carrierLinks, ...(options?.links ?? [])];
        const { baggage: mergedBaggage, conflicts } = mergeCarrierBaggage(carriers, allowlisted);
        const traced = Effect.withSpan(effect, name, {
          ...options,
          root: true,
          ...(allLinks.length > 0 ? { links: allLinks } : {}),
        });
        if (mergedBaggage === undefined && conflicts.length === 0) return traced;
        const baseTracer = fiber.getRef(Tracer.Tracer);
        const wrappedTracer = wrapTracerWithContextTransform(baseTracer, (ctx) => {
          const next = mergedBaggage !== undefined ? otelPropagation.setBaggage(ctx, mergedBaggage) : ctx;
          return stripBaggageFromContext(next, conflicts);
        });
        return Effect.provideService(traced, Tracer.Tracer, wrappedTracer);
      }),
    ),
);

/** Options for {@link traceDurableObjectMethods}. */
export interface TraceDurableObjectMethodsOptions {
  /**
   * Accept a trailing W3C context argument appended by callers with `propagateRpcContext: true`:
   * remove it from the arguments and extract its trace context and baggage with the configured
   * propagator as the parent of the SERVER span. Defaults to `false` (arguments pass through
   * untouched). Rollout order: deploy callees with `acceptRpcCarrier: true` first, then enable
   * `propagateRpcContext: true` on callers.
   */
  readonly acceptRpcCarrier?: boolean;
}

/** Options for {@link traceDurableObjectStub}. */
export interface TraceDurableObjectStubOptions {
  /**
   * Opt in to appending the active context to Durable Object RPC calls: the configured propagator
   * injects `traceparent`, `tracestate`, and `baggage` into a plain object passed as one trailing
   * argument, captured inside the stub's `CLIENT` span so the DO's `SERVER` span parents directly
   * to the `CLIENT` span. Defaults to `false` (arguments pass through unchanged).
   */
  readonly propagateRpcContext?: boolean;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function toEffect(result: unknown): Effect.Effect<unknown, unknown, unknown> {
  if (Effect.isEffect(result)) return result;
  if (isThenable(result)) return Effect.tryPromise({ try: () => result, catch: (cause) => cause });
  return Effect.succeed(result);
}

/**
 * Wraps each Effect/Stream-returning method of a Durable Object implementation in a semconv 1.41.0
 * `SERVER` span named `${className}/${method}` with `rpc.system.name: "cloudflare_durable_object"`,
 * `rpc.method: "${className}/${method}"`, and `o11y.durable_object.class: className`.
 *
 * When `options.acceptRpcCarrier` is `true`, a trailing W3C context argument appended by a caller
 * with `propagateRpcContext: true` is removed from the arguments, and its trace context and
 * baggage are extracted with the configured propagator as the SERVER span's parent.
 */
export function traceDurableObjectMethods<T extends Record<string, unknown>>(
  className: string,
  methods: T,
  options?: TraceDurableObjectMethodsOptions,
): T {
  const accept = options?.acceptRpcCarrier === true;
  return Object.fromEntries(
    Object.entries(methods).map(([name, member]) => {
      if (typeof member !== "function") return [name, member];
      const spec = durableObjectSpanSpec(className, name, OtelSpanKind.SERVER);
      const spanOptions = specToSpanOptions(spec);
      return [
        name,
        function (this: unknown, ...args: readonly unknown[]) {
          if (accept) {
            const { args: cleanArgs, carrier } = takeRpcContext(args);
            const result: unknown = Reflect.apply(member, this, cleanArgs);
            return applySpanToValue(result, spec.name, spanOptions, carrier);
          }
          const result: unknown = Reflect.apply(member, this, args);
          return applySpanToValue(result, spec.name, spanOptions);
        },
      ];
    }),
  ) as T;
}

/**
 * Wraps a caller-side Durable Object RPC Effect in a semconv 1.41.0 `CLIENT` span named
 * `${className}/${method}` with `rpc.system.name: "cloudflare_durable_object"`,
 * `rpc.method: "${className}/${method}"`, and `o11y.durable_object.class: className`.
 */
export const traceDurableObjectCall: {
  (className: string, method: string): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, className: string, method: string): Effect.Effect<A, E, R>;
} = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(effect: Effect.Effect<A, E, R>, className: string, method: string): Effect.Effect<A, E, R> => {
    const spec = durableObjectSpanSpec(className, method, OtelSpanKind.CLIENT);
    return Effect.withSpan(effect, spec.name, specToSpanOptions(spec));
  },
);

/**
 * Wraps a Durable Object stub (including proxy-based stubs whose methods return dual Effect/Stream
 * values) so every Effect or Stream call runs inside a semconv 1.41.0 `CLIENT` span while
 * preserving both `Effect` and `Stream` capabilities.
 *
 * Arguments pass through unchanged by default. Set `propagateRpcContext: true` (after deploying
 * callees with `acceptRpcCarrier: true`) to inject the active trace context and baggage, captured
 * inside the `CLIENT` span, as one trailing plain-object argument. When `propagateRpcContext: true` is enabled, every traced RPC method
 * returns an Effect (and dual Stream) that awaits Effect, Stream, or Promise/thenable results when
 * run; callers invoking raw Promise-based stubs directly with `await stub.method()` should use
 * `@libo11y/workers`'s `traceDurableObjectStub` instead.
 */
export function traceDurableObjectStub<T extends object>(
  className: string,
  stub: T,
  options?: TraceDurableObjectStubOptions,
): T {
  const propagate = options?.propagateRpcContext === true;
  return new Proxy(stub, {
    get(target, prop, receiver) {
      if (typeof prop !== "string" || prop === "then") {
        return Reflect.get(target, prop, receiver);
      }
      const member: unknown = Reflect.get(target, prop, receiver);
      if (typeof member !== "function") return member;
      const spec = durableObjectSpanSpec(className, prop, OtelSpanKind.CLIENT);
      const spanOptions = specToSpanOptions(spec);
      if (!propagate || NON_RPC_METHODS.has(prop)) {
        return (...args: readonly unknown[]) => {
          const result: unknown = Reflect.apply(member, target, args);
          return applySpanToValue(result, spec.name, spanOptions);
        };
      }
      const invokeInsideSpan = (args: readonly unknown[]) =>
        Effect.withFiber((fiber) => {
          const telemetry = Context.getOrUndefined(fiber.context, Libo11yTelemetry);
          let ctx = otelContext.active();
          const span = getPropagatedSpan(Context.getOrUndefined(fiber.context, Tracer.ParentSpan));
          if (span !== undefined) {
            ctx = contextOfSpan(span, ctx);
          }
          const carrier = injectRpcContext(telemetry, ctx);
          const callArgs = carrier !== undefined ? [...args, carrier] : args;
          return Effect.sync(() => Reflect.apply(member, target, callArgs));
        });
      return (...args: readonly unknown[]) => {
        const tracedEffect = Effect.flatMap(invokeInsideSpan(args), toEffect).pipe(
          Effect.withSpan(spec.name, spanOptions),
        );
        const tracedStream = Stream.unwrap(
          Effect.map(invokeInsideSpan(args), (result) =>
            Stream.isStream(result) ? result : Stream.fromEffect(toEffect(result)),
          ),
        ).pipe(Stream.withSpan(spec.name, spanOptions));
        return Object.assign(tracedEffect, {
          [Stream.TypeId]: tracedStream[Stream.TypeId],
          channel: tracedStream.channel,
        });
      };
    },
  });
}

/**
 * Enriches Effect RPC handler functions inside a Durable Object by annotating the active Effect
 * RPC server span with `o11y.durable_object.class: className` without opening a duplicate span.
 */
export function enrichDurableObjectRpc<T extends Record<string, unknown>>(className: string, handlers: T): T {
  const attrs = durableObjectEnrichAttributes(className) as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    Object.entries(handlers).map(([name, member]) => {
      if (typeof member !== "function") return [name, member];
      return [
        name,
        function (this: unknown, ...args: readonly unknown[]) {
          const result: unknown = Reflect.apply(member, this, args);
          return annotateValue(result, attrs);
        },
      ];
    }),
  ) as T;
}

/** Options for {@link withAlarmSpan}. */
export interface AlarmSpanOptions {
  /** Detached originating carriers to link onto the alarm root span (deduplicated). */
  readonly links?: CarrierInput;
  /** Additional span attributes to record on the alarm span. */
  readonly attributes?: Readonly<Record<string, unknown>>;
}

function isAlarmSpanOptions(value: CarrierInput | AlarmSpanOptions): value is AlarmSpanOptions {
  if (value === null || value === undefined || typeof value !== "object") return false;
  if (Symbol.iterator in value) return false;
  if ("traceparent" in value) return false;
  return "links" in value || "attributes" in value;
}

/**
 * Runs a Durable Object alarm callback in a root `SERVER` span (`${className} alarm ${callback}`)
 * with `o11y.durable_object.class` and `faas.trigger: "timer"`, optionally linked to originating
 * detached carriers.
 */
export const withAlarmSpan: {
  (
    className: string,
    callback: string,
    linksOrOptions?: CarrierInput | AlarmSpanOptions,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    className: string,
    callback: string,
    linksOrOptions?: CarrierInput | AlarmSpanOptions,
  ): Effect.Effect<A, E, R>;
} = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    className: string,
    callback: string,
    linksOrOptions?: CarrierInput | AlarmSpanOptions,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const spec = alarmSpanSpec(className, callback);
      const opts =
        linksOrOptions !== undefined && isAlarmSpanOptions(linksOrOptions)
          ? linksOrOptions
          : { links: linksOrOptions };
      const links =
        opts.links === undefined ? [] : toEffectSpanLinks(linksFromCarriers(normalizeCarriers(opts.links)));
      return Effect.withSpan(
        effect,
        spec.name,
        specToSpanOptions(spec, {
          root: true,
          links,
          ...(opts.attributes === undefined ? {} : { attributes: opts.attributes }),
        }),
      );
    }),
);

/**
 * Runs a Cloudflare Workers scheduled/cron job in a root `SERVER` span (`scheduled ${job ?? cron}`)
 * with `faas.trigger: "timer"`, `faas.cron`, and optional ISO `faas.time`.
 */
export const withCronSpan: {
  (
    cron: string,
    jobOrOptions?: string | ScheduledSpanOptions,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cron: string,
    jobOrOptions?: string | ScheduledSpanOptions,
  ): Effect.Effect<A, E, R>;
} = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cron: string,
    jobOrOptions?: string | ScheduledSpanOptions,
  ): Effect.Effect<A, E, R> => {
    const spec = scheduledSpanSpec(
      cron,
      typeof jobOrOptions === "string" ? { job: jobOrOptions } : jobOrOptions,
    );
    return Effect.withSpan(effect, spec.name, specToSpanOptions(spec, { root: true }));
  },
);

/** Options for {@link withQueueBatchSpan}. */
export interface QueueBatchSpanOptions<M = unknown> {
  /** Property name carrying the serialized detached Carrier on each message body. Default "_o11y". */
  readonly carrierField?: string;
  /**
   * Custom carrier extractor per streamed message. Defaults to extracting `carrierField` from
   * `message` or `message.body` via `@libo11y/core/edge`'s `extractQueueCarrier`.
   */
  readonly extractCarrier?: (message: M) => Carrier | null | undefined;
  /**
   * Optional callback invoked with the final streamed message count before the batch span ends
   * (for example, to record an application batch-size histogram).
   */
  readonly onBatchCount?: (count: number) => Effect.Effect<void> | void;
}

function defaultExtractMessageCarrier(message: unknown, field: string): Carrier | undefined {
  const direct = extractQueueCarrier(message, { field });
  if (direct !== undefined) return direct;
  if (typeof message === "object" && message !== null && "body" in message) {
    return extractQueueCarrier((message as { readonly body: unknown }).body, { field });
  }
  return undefined;
}

/**
 * Wraps a streaming Cloudflare Queues consumer `(messages: Stream<M>) => Effect<A, E, R>` in a
 * root `CONSUMER` span (`process ${queue}`), extracting deduplicated `_o11y` detached carriers
 * from each message as span links, recording `messaging.batch.message_count`, and invoking
 * `options.onBatchCount` before the span ends.
 */
export function withQueueBatchSpan<M = unknown>(
  queue: string,
  options: QueueBatchSpanOptions<M> = {},
): <SE, SR, A, E, R>(
  consume: (messages: Stream.Stream<M, SE, SR>) => Effect.Effect<A, E, R>,
) => (messages: Stream.Stream<M, SE, SR>) => Effect.Effect<A, E, R> {
  const field = options.carrierField ?? DEFAULT_CARRIER_FIELD;
  const spec = queueBatchSpanSpec(queue);
  const spanOptions = specToSpanOptions(spec, { root: true });

  return (consume) => (messages) =>
    Effect.suspend(() => {
      let count = 0;
      const seen = new Set<string>();
      return Effect.gen(function* () {
        const currentSpan = yield* Effect.option(Effect.currentSpan);
        const tapped = Stream.tap(messages, (message) =>
          Effect.sync(() => {
            count++;
            const carrier =
              options.extractCarrier !== undefined
                ? options.extractCarrier(message)
                : defaultExtractMessageCarrier(message, field);
            if (carrier === undefined || carrier === null) return;
            const links = linksFromCarriers([carrier]);
            const fresh: OtelLink[] = [];
            for (const link of links) {
              const key = `${link.context.traceId}:${link.context.spanId}`;
              if (seen.has(key)) continue;
              seen.add(key);
              fresh.push(link);
            }
            if (fresh.length > 0 && Option.isSome(currentSpan)) {
              currentSpan.value.addLinks(toEffectSpanLinks(fresh));
            }
          }),
        );
        return yield* consume(tapped).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              const annotate = Effect.annotateCurrentSpan("messaging.batch.message_count", count);
              if (options.onBatchCount === undefined) return annotate;
              return annotate.pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    const res = options.onBatchCount?.(count);
                    return Effect.isEffect(res) ? res : Effect.void;
                  }),
                ),
              );
            }),
          ),
        );
      }).pipe(Effect.withSpan(spec.name, spanOptions));
    });
}
