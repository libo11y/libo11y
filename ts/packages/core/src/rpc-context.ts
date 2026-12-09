/**
 * W3C context propagation across JS RPC calls (Cloudflare Durable Object and Service Binding RPC).
 *
 * The caller injects the active context through the configured OpenTelemetry TextMapPropagator
 * (by default W3C `traceparent`, `tracestate`, and `baggage`) into a plain string map, and appends it
 * as one trailing argument `{ [RPC_CONTEXT_KEY]: carrier }`. The callee removes that trailing
 * argument and extracts the context with the same propagator. Nothing is signed: JS RPC is reachable
 * only through bindings inside the account, so the carrier is trusted as an internal hop, as
 * headers on an internal service-binding fetch are.
 *
 * Both sides are opt-in so default RPC arguments stay byte-identical.
 */
import {
  type Context,
  context,
  propagation,
  type TextMapGetter,
  type TextMapSetter,
} from "@opentelemetry/api";
import type { Telemetry } from "./telemetry.ts";

/** The key of the trailing RPC argument that carries the propagated context. */
export const RPC_CONTEXT_KEY = "__libo11y_rpc_context_v1";

/** The trailing RPC argument a caller appends: the propagator's fields as a plain string map. */
export interface RpcContextArgument {
  readonly [RPC_CONTEXT_KEY]: Readonly<Record<string, string>>;
}

/**
 * Methods of Fetcher, WorkerEntrypoint and DurableObjectStub that are not user JS RPC methods and
 * never receive a context argument.
 */
export const NON_RPC_METHODS: ReadonlySet<string> = new Set([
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

const MAP_SETTER: TextMapSetter<Record<string, string>> = {
  set: (carrier, key, value) => {
    carrier[key] = value;
  },
};

const MAP_GETTER: TextMapGetter<Readonly<Record<string, string>>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => carrier[key],
};

/**
 * Injects ctx (default: the active context) through telemetry's propagator, or the global one when
 * telemetry is omitted, and returns the trailing RPC argument. Returns undefined when the
 * propagator wrote nothing or threw.
 */
export function injectRpcContext(
  telemetry?: Telemetry,
  ctx: Context = context.active(),
): RpcContextArgument | undefined {
  const carrier: Record<string, string> = {};
  try {
    (telemetry?.propagator ?? propagation).inject(ctx, carrier, MAP_SETTER);
  } catch {
    // Propagation never fails the RPC call.
    return undefined;
  }
  return Object.keys(carrier).length === 0 ? undefined : { [RPC_CONTEXT_KEY]: carrier };
}

/** Reports whether value is a trailing RPC context argument: one key whose value maps strings to strings. */
export function isRpcContextArgument(value: unknown): value is RpcContextArgument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== RPC_CONTEXT_KEY) return false;
  const carrier = (value as Record<string, unknown>)[RPC_CONTEXT_KEY];
  if (typeof carrier !== "object" || carrier === null || Array.isArray(carrier)) return false;
  return Object.values(carrier).every((v) => typeof v === "string");
}

/**
 * Splits a trailing RPC context argument off args. Returns args unchanged (copied) and no carrier
 * when the last argument is not one.
 */
export function takeRpcContext(args: readonly unknown[]): {
  readonly args: unknown[];
  readonly carrier: Readonly<Record<string, string>> | undefined;
} {
  const last = args.length > 0 ? args[args.length - 1] : undefined;
  if (isRpcContextArgument(last)) return { args: args.slice(0, -1), carrier: last[RPC_CONTEXT_KEY] };
  return { args: [...args], carrier: undefined };
}

/**
 * Extracts carrier onto base (default: the active context) through telemetry's propagator, or the
 * global one when telemetry is omitted. Returns base when extraction throws.
 */
export function extractRpcContext(
  carrier: Readonly<Record<string, string>>,
  telemetry?: Telemetry,
  base: Context = context.active(),
): Context {
  try {
    return (telemetry?.propagator ?? propagation).extract(base, carrier, MAP_GETTER);
  } catch {
    return base;
  }
}
