/**
 * Structured-cloneable RPC carrier envelope for propagating trace context and W3C baggage
 * (including tenant routing attributes) across Cloudflare Workers JS RPC boundaries (Durable
 * Object RPC methods and Service Binding WorkerEntrypoint RPC methods).
 *
 * Shared by @libo11y/workers and @libo11y/effect so caller stubs and server method wrappers use
 * one exact wire format without duplicating propagation or stripping logic.
 */
import {
  type Context,
  context,
  isSpanContextValid,
  propagation,
  type TextMapGetter,
  type TextMapSetter,
  trace,
} from "@opentelemetry/api";
import { W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { type Carrier, captureContext } from "../detached.ts";
import type { Telemetry } from "../telemetry.ts";
import { getGlobalTenantAttribute, getTenantAttribute, resolveTenant } from "../tenant.ts";

/** Discriminator key on structured-cloneable RPC carrier envelopes appended to RPC arguments. */
export const RPC_CARRIER_ENVELOPE_KEY = "__libo11y_rpc_carrier_v1" as const;

/** Structured-cloneable trailing argument carrying a detached Carrier across JS RPC hops. */
export interface RpcCarrierEnvelope {
  readonly [RPC_CARRIER_ENVELOPE_KEY]: true;
  readonly carrier: Carrier;
}

const MAP_SETTER: TextMapSetter<Record<string, string>> = {
  set: (carrier, key, value) => {
    carrier[key] = value;
  },
};

const MAP_GETTER: TextMapGetter<Record<string, string>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => carrier[key],
};

const FALLBACK_TRACE = new W3CTraceContextPropagator();
const FALLBACK_BAGGAGE = new W3CBaggagePropagator();

function isValidCarrierShape(value: unknown): value is Carrier {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.traceparent !== "string") return false;
  if (obj.tracestate !== undefined && typeof obj.tracestate !== "string") return false;
  if (obj.baggage !== undefined && typeof obj.baggage !== "string") return false;
  return true;
}

/** Reports whether value is a libo11y RPC carrier envelope. */
export function isRpcCarrierEnvelope(value: unknown): value is RpcCarrierEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return obj[RPC_CARRIER_ENVELOPE_KEY] === true && isValidCarrierShape(obj.carrier);
}

/** Wraps carrier in a structured-cloneable RPC envelope suitable for trailing RPC args. */
export function makeRpcCarrierEnvelope(carrier: Carrier): RpcCarrierEnvelope {
  return { [RPC_CARRIER_ENVELOPE_KEY]: true, carrier };
}

/**
 * Strips a trailing RpcCarrierEnvelope from args if present, returning clean args for the target
 * method alongside the extracted Carrier (or undefined when no envelope was attached).
 */
export function stripRpcCarrierFromArgs(args: readonly unknown[]): {
  readonly args: unknown[];
  readonly carrier: Carrier | undefined;
} {
  if (args.length > 0) {
    const last = args[args.length - 1];
    if (isRpcCarrierEnvelope(last)) {
      return { args: args.slice(0, -1), carrier: last.carrier };
    }
  }
  return { args: [...args], carrier: undefined };
}

/**
 * Captures the active span context and W3C baggage (including tenant routing attributes) for an
 * outbound RPC call. Unlike `captureContext`, this also captures baggage when no valid span is
 * active so `withTenant` alone still survives RPC hops. Returns undefined when neither trace
 * context nor baggage is present.
 */
export function captureRpcCarrier(
  telemetry?: Telemetry,
  ctx: Context = context.active(),
): Carrier | undefined {
  const captured = captureContext(telemetry, ctx);
  const out: Record<string, string> = {};
  const prop = telemetry?.propagator ?? propagation;
  try {
    prop.inject(ctx, out, MAP_SETTER);
  } catch {
    // Propagation errors never fail the RPC call.
  }

  let baggage =
    captured.baggage ?? (out.baggage !== undefined && out.baggage !== "" ? out.baggage : undefined);
  if (baggage === undefined) {
    // Non-global createTelemetry() tests without a global propagator may still hold baggage or
    // fallback tenant context directly on ctx.
    let effectiveCtx = ctx;
    const tenantAttr = getTenantAttribute(telemetry) ?? getGlobalTenantAttribute();
    if (tenantAttr !== undefined) {
      const activeTenant = resolveTenant(ctx, tenantAttr);
      const currentBag = propagation.getBaggage(ctx);
      if (activeTenant !== undefined && currentBag?.getEntry(tenantAttr)?.value !== activeTenant) {
        const nextBag = (currentBag ?? propagation.createBaggage()).setEntry(tenantAttr, {
          value: activeTenant,
        });
        effectiveCtx = propagation.setBaggage(ctx, nextBag);
      }
    }
    const fallbackOut: Record<string, string> = {};
    FALLBACK_BAGGAGE.inject(effectiveCtx, fallbackOut, MAP_SETTER);
    if (fallbackOut.baggage !== undefined && fallbackOut.baggage !== "") {
      baggage = fallbackOut.baggage;
    }
  }

  if (captured.traceparent === "" && baggage === undefined) return undefined;
  return {
    traceparent: captured.traceparent,
    ...(captured.tracestate === undefined ? {} : { tracestate: captured.tracestate }),
    ...(baggage === undefined ? {} : { baggage }),
  };
}

/**
 * Restores parent span context and W3C baggage from an inbound RPC Carrier onto baseCtx.
 */
export function extractRpcCarrierContext(
  carrier: Carrier,
  telemetry?: Telemetry,
  baseCtx: Context = context.active(),
): Context {
  const headers: Record<string, string> = {};
  if (carrier.traceparent !== "") headers.traceparent = carrier.traceparent;
  if (carrier.tracestate !== undefined && carrier.tracestate !== "") headers.tracestate = carrier.tracestate;
  if (carrier.baggage !== undefined && carrier.baggage !== "") headers.baggage = carrier.baggage;
  if (Object.keys(headers).length === 0) return baseCtx;

  const prop = telemetry?.propagator ?? propagation;
  let extracted = baseCtx;
  try {
    extracted = prop.extract(extracted, headers, MAP_GETTER);
  } catch {
    // Fall back to canonical W3C extractors below.
  }

  if (carrier.traceparent !== "") {
    const sc = trace.getSpanContext(extracted);
    if (sc === undefined || !isSpanContextValid(sc)) {
      extracted = FALLBACK_TRACE.extract(extracted, headers, MAP_GETTER);
    }
  }
  if (
    carrier.baggage !== undefined &&
    carrier.baggage !== "" &&
    propagation.getBaggage(extracted) === undefined
  ) {
    extracted = FALLBACK_BAGGAGE.extract(extracted, headers, MAP_GETTER);
  }
  return extracted;
}
