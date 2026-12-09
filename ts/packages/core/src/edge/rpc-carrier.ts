/**
 * Authenticated, structured-cloneable RPC carrier envelope for propagating trace context and W3C
 * baggage (including tenant routing attributes) across Cloudflare Workers JS RPC boundaries
 * (Durable Object RPC methods and Service Binding WorkerEntrypoint RPC methods).
 *
 * Envelopes are opt-in on both caller (`propagateRpcContext: true`) and callee
 * (`acceptRpcCarrier: true`) and authenticated with HMAC-SHA256 over the target class/service
 * name, RPC method name, and carrier fields using a shared secret of at least 32 UTF-8 bytes
 * from `env` (`rpcCarrierSecret`). Unsigned, malformed, cross-method replayed, or forged
 * envelopes are ignored and left untouched in the argument list.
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
import { O11yError } from "../errors.ts";
import { hmacSha256 } from "../hmac.ts";
import type { Telemetry } from "../telemetry.ts";
import { getGlobalTenantAttribute, getTenantAttribute, resolveTenant } from "../tenant.ts";
import { hexEncode, utf8Encode } from "../utf8.ts";

/** Discriminator key on structured-cloneable RPC carrier envelopes appended to RPC arguments. */
export const RPC_CARRIER_ENVELOPE_KEY = "__libo11y_rpc_carrier_v1" as const;

/** Minimum UTF-8 byte length for `rpcCarrierSecret` (matching core's PII HMAC key floor). */
export const MIN_RPC_CARRIER_SECRET_BYTES = 32;

/** Target class/service and RPC method name bound into an RPC carrier envelope's HMAC. */
export interface RpcCarrierBinding {
  readonly target: string;
  readonly method: string;
}

/** Structured-cloneable trailing argument carrying an HMAC-authenticated detached Carrier across JS RPC hops. */
export interface RpcCarrierEnvelope {
  readonly [RPC_CARRIER_ENVELOPE_KEY]: true;
  readonly carrier: Carrier;
  readonly mac: string;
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

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Validates and UTF-8 encodes an RPC carrier HMAC secret, requiring at least 32 bytes.
 * Call once at wrapper construction so the encoded key is reused on every RPC invocation.
 */
export function validateRpcCarrierSecret(secret: unknown, label: string): Uint8Array {
  let bytes: Uint8Array;
  if (typeof secret === "string") {
    bytes = utf8Encode(secret);
  } else if (secret instanceof Uint8Array) {
    bytes = secret;
  } else {
    throw new O11yError(
      "INVALID_OPTION",
      `o11y: ${label} must be a string or Uint8Array of at least ${MIN_RPC_CARRIER_SECRET_BYTES} bytes`,
    );
  }
  if (bytes.byteLength < MIN_RPC_CARRIER_SECRET_BYTES) {
    throw new O11yError(
      "INVALID_OPTION",
      `o11y: ${label} must be at least ${MIN_RPC_CARRIER_SECRET_BYTES} bytes (got ${bytes.byteLength})`,
    );
  }
  return bytes;
}

function secretToBytes(secret: string | Uint8Array, label: string): Uint8Array {
  if (secret instanceof Uint8Array && secret.byteLength >= MIN_RPC_CARRIER_SECRET_BYTES) {
    return secret;
  }
  return validateRpcCarrierSecret(secret, label);
}

function canonicalCarrierInput(carrier: Carrier, binding: RpcCarrierBinding): Uint8Array {
  const tg = binding.target;
  const m = binding.method;
  const tp = carrier.traceparent;
  const ts = carrier.tracestate ?? "";
  const bg = carrier.baggage ?? "";
  return utf8Encode(
    `v1:${tg.length}:${tg}:${m.length}:${m}:${tp.length}:${tp}:${ts.length}:${ts}:${bg.length}:${bg}`,
  );
}

function isValidCarrierShape(value: unknown): value is Carrier {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.traceparent !== "string") return false;
  if (obj.tracestate !== undefined && typeof obj.tracestate !== "string") return false;
  if (obj.baggage !== undefined && typeof obj.baggage !== "string") return false;
  return true;
}

/** Reports whether value has the shape of a signed libo11y RPC carrier envelope (does not verify HMAC). */
export function isRpcCarrierEnvelope(value: unknown): value is RpcCarrierEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj[RPC_CARRIER_ENVELOPE_KEY] === true &&
    isValidCarrierShape(obj.carrier) &&
    typeof obj.mac === "string" &&
    obj.mac.length === 64
  );
}

/** Wraps carrier in an HMAC-SHA256-authenticated, structured-cloneable RPC envelope bound to target and method. */
export function makeRpcCarrierEnvelope(
  carrier: Carrier,
  secret: string | Uint8Array,
  binding: RpcCarrierBinding,
): RpcCarrierEnvelope {
  const keyBytes = secretToBytes(secret, "rpcCarrierSecret");
  const mac = hexEncode(hmacSha256(keyBytes, canonicalCarrierInput(carrier, binding)));
  return { [RPC_CARRIER_ENVELOPE_KEY]: true, carrier, mac };
}

/**
 * Verifies value as an HMAC-authenticated RpcCarrierEnvelope bound to target and method using
 * secret, returning its Carrier when valid or undefined if value is not an envelope, unsigned,
 * malformed, cross-method replayed, or forged.
 */
export function verifyRpcCarrierEnvelope(
  value: unknown,
  secret: string | Uint8Array,
  binding: RpcCarrierBinding,
): Carrier | undefined {
  if (!isRpcCarrierEnvelope(value)) return undefined;
  const keyBytes = secretToBytes(secret, "rpcCarrierSecret");
  const expected = hexEncode(hmacSha256(keyBytes, canonicalCarrierInput(value.carrier, binding)));
  if (!constantTimeEqual(value.mac, expected)) return undefined;
  return value.carrier;
}

/**
 * Strips a trailing authenticated RpcCarrierEnvelope from args if and only if its HMAC verifies
 * against secret and binding (target + method). Unsigned, malformed, cross-method replayed, or
 * forged envelopes are ignored and left untouched in args.
 */
export function stripRpcCarrierFromArgs(
  args: readonly unknown[],
  secret: string | Uint8Array,
  binding: RpcCarrierBinding,
): {
  readonly args: unknown[];
  readonly carrier: Carrier | undefined;
} {
  const keyBytes = secretToBytes(secret, "rpcCarrierSecret");
  if (args.length > 0) {
    const last = args[args.length - 1];
    const verified = verifyRpcCarrierEnvelope(last, keyBytes, binding);
    if (verified !== undefined) {
      return { args: args.slice(0, -1), carrier: verified };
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
