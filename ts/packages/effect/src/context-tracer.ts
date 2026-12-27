/**
 * The Effect Tracers that decide which OpenTelemetry context a step of an Effect runs in: the
 * baggage scopes (withBaggage, withTenant, withLinkedContext, the RPC callee side), and the tracer of
 * the libo11y layers where Effect cannot keep a fiber's context itself.
 *
 * Effect calls a tracer's context hook for every primitive a fiber evaluates, so the work here is
 * done once per context and remembered.
 */
import { type Context as OtelContext, context as otelContext } from "@opentelemetry/api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Supervisor from "effect/Supervisor";
import * as Tracer from "effect/Tracer";

type AnyFiber = Fiber.Fiber<unknown, unknown>;

/**
 * Changes the baggage of an OpenTelemetry context. The result is kept per context, so it must depend
 * on nothing but the context it is given, and applying it to its own result must change nothing.
 */
export type OtelContextTransform = (ctx: OtelContext) => OtelContext;

/** How many results a Chain keeps before it starts again. */
const MAX_APPLIED = 64;

/**
 * The transforms of nested scopes, outermost first, and their results.
 *
 * The results are weak on the context they start from, so a scope that outlives a request does not
 * keep the request's context. A result can be where later work starts, and then keeps the next
 * result alive, and so on. So a result stands for itself, which ends that within one chain, and the
 * results are dropped after MAX_APPLIED, which ends it between chains that start work in each
 * other's contexts.
 */
class Chain {
  readonly transforms: readonly OtelContextTransform[];
  private applied = new WeakMap<OtelContext, OtelContext>();
  private count = 0;
  private longer: WeakMap<Chain, Chain> | undefined;

  constructor(transforms: readonly OtelContextTransform[]) {
    this.transforms = transforms;
  }

  apply(ctx: OtelContext): OtelContext {
    if (this.transforms.length === 0) return ctx;
    const known = this.applied.get(ctx);
    if (known !== undefined) return known;
    let next = ctx;
    for (const transform of this.transforms) next = transform(next);
    if (++this.count > MAX_APPLIED) {
      this.applied = new WeakMap();
      this.count = 1;
    }
    this.applied.set(ctx, next);
    this.applied.set(next, next);
    return next;
  }

  /** This chain with the scopes of inner nested in it. */
  with(inner: Chain | undefined): Chain {
    if (inner === undefined) return this;
    this.longer ??= new WeakMap();
    let chain = this.longer.get(inner);
    if (chain === undefined) {
      chain = new Chain([...this.transforms, ...inner.transforms]);
      this.longer.set(inner, chain);
    }
    return chain;
  }
}

/** Finds the contexts the steps of fibers start from, where Effect does not restore them. */
interface Origin {
  /** The context a step of fiber starts from. active is active now, outside outside every step. */
  start(fiber: AnyFiber, active: OtelContext, outside: OtelContext): OtelContext;
  /** Called around each step, so that every later step and new fiber passes through here too. */
  claim(fiber: AnyFiber): void;
}

/** The Origin of the installed libo11y layer. Without one, a step starts from the active context. */
const CurrentOrigin = Context.Reference<Origin | undefined>("@libo11y/effect/Origin", {
  defaultValue: () => undefined,
});

/**
 * The step that is running, if any, set while its tracers are called and it is evaluated. A step can
 * run others inside it, by waking or starting another fiber.
 */
let stepFiber: AnyFiber | undefined;
let stepChain: Chain | undefined;
let stepOutside: OtelContext | undefined;
/** Tells one step from another: 0 outside every step. */
let stepId = 0;
let lastStepId = 0;

/** The span that is being started, if any, and the scopes already asked to start it. */
let spanFiber: AnyFiber | undefined;
let spanChain: Chain | undefined;

interface ContextTracer {
  readonly root: Tracer.Tracer;
  readonly chain: Chain;
  readonly origin: Origin | undefined;
}

/** The tracers made here. Any other may have one of these behind it. */
const known = new WeakMap<Tracer.Tracer, ContextTracer>();

function makeContextTracer(root: Tracer.Tracer, own: Chain, origin: Origin | undefined): Tracer.Tracer {
  const tracer = Tracer.make({
    span(options) {
      const fiber = Fiber.getCurrent();
      const outerFiber = spanFiber;
      const outerChain = spanChain;
      const chain = own.with(fiber !== undefined && outerFiber === fiber ? outerChain : undefined);
      spanFiber = fiber;
      spanChain = chain;
      try {
        return otelContext.with(chain.apply(otelContext.active()), () => root.span(options));
      } finally {
        spanFiber = outerFiber;
        spanChain = outerChain;
      }
    },
    context(primitive, fiber) {
      const outerFiber = stepFiber;
      const outerChain = stepChain;
      const outerOutside = stepOutside;
      const outerId = stepId;
      const active = otelContext.active();
      // Another tracer of ours may already have this step, with a tracer we do not know between us.
      // Its scopes are nested in ours, so they are applied again after ours.
      const nested = outerFiber === fiber;
      const chain = nested ? own.with(outerChain) : own;
      const outside = outerOutside ?? active;
      const start = nested || origin === undefined ? active : origin.start(fiber, active, outside);
      if (!nested) origin?.claim(fiber);
      stepFiber = fiber;
      stepChain = chain;
      stepOutside = outside;
      stepId = ++lastStepId;
      try {
        return otelContext.with(chain.apply(start), () =>
          root.context !== undefined
            ? root.context(primitive, fiber)
            : primitive["~effect/Effect/evaluate"](fiber),
        );
      } finally {
        stepFiber = outerFiber;
        stepChain = outerChain;
        stepOutside = outerOutside;
        stepId = outerId;
        if (!nested) origin?.claim(fiber);
      }
    },
  });
  known.set(tracer, { root, chain: own, origin });
  return tracer;
}

/**
 * Runs effect with transform applied to its OpenTelemetry context, after the transforms of the scopes
 * fiber is already in, so the innermost scope wins. That holds with a tracer of the application
 * installed between two scopes too.
 */
export function provideContextTransform<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fiber: AnyFiber,
  transform: OtelContextTransform,
): Effect.Effect<A, E, R> {
  return Effect.provideService(effect, Tracer.Tracer, contextTransformTracer(fiber, transform));
}

/** The tracer provideContextTransform installs, for a Stream. */
export function contextTransformTracer(fiber: AnyFiber, transform: OtelContextTransform): Tracer.Tracer {
  const base = fiber.getRef(Tracer.Tracer);
  const existing = known.get(base);
  return makeContextTracer(
    existing?.root ?? base,
    new Chain([...(existing?.chain.transforms ?? []), transform]),
    existing === undefined ? fiber.getRef(CurrentOrigin) : existing.origin,
  );
}

/**
 * Whether Effect restores a fiber's async context when the fiber resumes. This is the check Effect
 * makes. It is false in browsers and in a Worker that has nodejs_als without nodejs_compat.
 */
const effectRestoresContext: boolean = (() => {
  try {
    const { process } = globalThis as {
      readonly process?: { getBuiltinModule?(id: string): { readonly AsyncResource?: unknown } | undefined };
    };
    return process?.getBuiltinModule?.("node:async_hooks")?.AsyncResource !== undefined;
  } catch {
    return false;
  }
})();

/** The context each fiber was started in, and the step of its parent that started it, 0 for none. */
const started = new WeakMap<AnyFiber, { readonly context: OtelContext; readonly step: number }>();

/** Notes the context of a fiber when it is made. Its first step may run in another fiber's. */
const noteStart: Supervisor.Supervisor = {
  onStart: (fiber, parent) => {
    // A pool starts a fiber when another one ends, which is not in a step of its parent. The active
    // context is then that of whatever ended the other one.
    const own = parent === undefined || parent === stepFiber ? undefined : started.get(parent)?.context;
    started.set(fiber, { context: own ?? otelContext.active(), step: own === undefined ? stepId : 0 });
  },
  onEnd: () => {},
  onBlock: () => {},
  onUnblock: () => {},
};

/** The step each fiber last ran in, 0 for none, and the context it started from if it was in one. */
const resumed = new WeakMap<AnyFiber, { readonly step: number; readonly start?: OtelContext }>();

/** Whether the running step has started fiber, which has not run yet. */
function startedHere(fiber: AnyFiber): boolean {
  const start = started.get(fiber);
  if (start !== undefined) return start.step === stepId;
  // A run with services no fiber had yet is not noted. IDs count up, so an older fiber than the one
  // whose step this is was not started in it.
  return stepFiber !== undefined && fiber.id > stepFiber.id;
}

/**
 * The context around the running fibers, for context managers that keep a context active only while a
 * function runs, as in browsers. A fiber there belongs to whatever is active around it when it
 * resumes, such as the open user action, but not to the step of the fiber that woke it.
 */
function aroundFibers(fiber: AnyFiber, active: OtelContext, outside: OtelContext): OtelContext {
  const last = resumed.get(fiber);
  if (stepId === 0) {
    if (last?.step !== 0) resumed.set(fiber, { step: 0 });
    return active;
  }
  if (last?.start !== undefined && last.step === stepId) return last.start;
  // A fiber that a step has just started belongs to that step.
  const start = last === undefined && startedHere(fiber) ? active : outside;
  resumed.set(fiber, { step: stepId, start });
  return start;
}

/** The context a fiber was started in, which is what Effect restores where it can. */
function startedIn(fiber: AnyFiber, active: OtelContext): OtelContext {
  const start = started.get(fiber);
  if (start !== undefined) return start.context;
  // Started before it was in the layer.
  started.set(fiber, { context: active, step: stepId });
  return active;
}

/** What Effect derives from a fiber's services, once for all fibers with the same ones. */
type FiberCache = {
  -readonly [K in "tracer" | "tracerContext" | "supervisor"]?: AnyFiber["cache"][K];
};

function makeOrigin(isClient: () => boolean): Origin {
  const claimed = new WeakSet<object>();
  const hooks = new WeakSet<object>();
  const origin: Origin = {
    start: (fiber, active, outside) =>
      isClient() ? aroundFibers(fiber, active, outside) : startedIn(fiber, active),
    claim(fiber) {
      const cache: FiberCache = fiber.cache;
      // A fiber that has left the layer is not ours.
      if (claimed.has(cache) || fiber.getRef(CurrentOrigin) !== origin) return;
      claimed.add(cache);
      // The application can install a Supervisor or a Tracer of its own, and with those as services
      // of the layer, the one installed last would replace the other. So what Effect derived from the
      // services is changed, and the application finds its own services as it left them. If a later
      // Effect refuses this, fibers start where they are resumed, as they do without the layer.
      // fiber-start.test.ts fails then.
      try {
        cache.supervisor =
          cache.supervisor === undefined ? noteStart : Supervisor.combine(cache.supervisor, noteStart);
        // With a tracer of the application outermost, what it does to the context could not be told
        // from a context that leaked in from another fiber. So a hook of ours goes around it, as it
        // does around a scope that was entered outside the layer.
        const { tracer = Tracer.nativeTracer, tracerContext } = cache;
        if (known.get(tracer)?.origin === origin || (tracerContext !== undefined && hooks.has(tracerContext)))
          return;
        const hook = makeContextTracer(tracer, new Chain([]), origin).context;
        if (hook === undefined) return;
        hooks.add(hook);
        cache.tracerContext = hook;
      } catch {
        // The telemetry must not fail the application.
      }
    },
  };
  return origin;
}

/**
 * A layer that installs the tracer make returns, and keeps the OpenTelemetry context of each fiber
 * its own where Effect does not. isClient says whether contexts do not follow async work, as in
 * browsers and React Native. It is asked at each step, because the telemetry may load later.
 */
export function contextTracerLayer<R>(
  make: Effect.Effect<Tracer.Tracer, never, R>,
  isClient: () => boolean,
): Layer.Layer<never, never, R> {
  if (effectRestoresContext) return Layer.effect(Tracer.Tracer, make);
  const origin = makeOrigin(isClient);
  return Layer.merge(
    Layer.effect(
      Tracer.Tracer,
      Effect.map(make, (base) => makeContextTracer(base, new Chain([]), origin)),
    ),
    Layer.succeed(CurrentOrigin, origin),
  );
}
