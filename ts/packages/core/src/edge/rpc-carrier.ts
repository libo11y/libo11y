/**
 * Authenticated, structured-cloneable RPC carrier envelope for propagating trace context and W3C
 * baggage (including tenant routing attributes) across Cloudflare Workers JS RPC boundaries
 * (Durable Object RPC methods and Service Binding WorkerEntrypoint RPC methods).
 *
 * Envelopes are opt-in on both caller (`propagateRpcContext: true`) and callee
 * (`acceptRpcCarrier: true`) and authenticated with HMAC-SHA256 over the carrier fields using a
 * shared secret from `env` (`rpcCarrierSecret`). Unsigned, malformed, or forged envelopes are
 * ignored and left untouched in the argument list.
 *
 * Uses a self-contained pure-TypeScript SHA-256 / HMAC-SHA256 implementation so signing and
 * verification are synchronous, zero-dependency, and bundle cleanly for workerd and browsers with
 * no Node builtins.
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
import type { Telemetry } from "../telemetry.ts";
import { getGlobalTenantAttribute, getTenantAttribute, resolveTenant } from "../tenant.ts";
import { utf8Encode } from "../utf8.ts";

/** Discriminator key on structured-cloneable RPC carrier envelopes appended to RPC arguments. */
export const RPC_CARRIER_ENVELOPE_KEY = "__libo11y_rpc_carrier_v1" as const;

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

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const padLen = (data.length + 9 + 63) & ~63;
  const buf = new Uint8Array(padLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function hmacSha256Hex(secret: Uint8Array, message: Uint8Array): string {
  const key = secret.length > 64 ? sha256(secret) : secret;
  const ipad = new Uint8Array(64 + message.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    const kb = i < key.length ? (key[i] ?? 0) : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  ipad.set(message, 64);
  const inner = sha256(ipad);
  opad.set(inner, 64);
  const digest = sha256(opad);
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function secretToBytes(secret: string | Uint8Array, label: string): Uint8Array {
  if (typeof secret === "string") {
    if (secret.length === 0) {
      throw new O11yError("INVALID_OPTION", `o11y: ${label} must be a non-empty string or Uint8Array`);
    }
    return utf8Encode(secret);
  }
  if (secret instanceof Uint8Array && secret.byteLength > 0) {
    return secret;
  }
  throw new O11yError("INVALID_OPTION", `o11y: ${label} must be a non-empty string or Uint8Array`);
}

/** Validates an RPC carrier HMAC secret, throwing O11yError("INVALID_OPTION") when missing or empty. */
export function validateRpcCarrierSecret(secret: unknown, label: string): string | Uint8Array {
  if (typeof secret === "string" && secret.length > 0) return secret;
  if (secret instanceof Uint8Array && secret.byteLength > 0) return secret;
  throw new O11yError("INVALID_OPTION", `o11y: ${label} must be a non-empty string or Uint8Array`);
}

function canonicalCarrierInput(carrier: Carrier): Uint8Array {
  const tp = carrier.traceparent;
  const ts = carrier.tracestate ?? "";
  const bg = carrier.baggage ?? "";
  return utf8Encode(`v1:${tp.length}:${tp}:${ts.length}:${ts}:${bg.length}:${bg}`);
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

/** Wraps carrier in an HMAC-SHA256-authenticated, structured-cloneable RPC envelope. */
export function makeRpcCarrierEnvelope(carrier: Carrier, secret: string | Uint8Array): RpcCarrierEnvelope {
  const keyBytes = secretToBytes(secret, "rpcCarrierSecret");
  const mac = hmacSha256Hex(keyBytes, canonicalCarrierInput(carrier));
  return { [RPC_CARRIER_ENVELOPE_KEY]: true, carrier, mac };
}

/**
 * Verifies value as an HMAC-authenticated RpcCarrierEnvelope using secret, returning its Carrier
 * when valid or undefined if value is not an envelope, unsigned, malformed, or forged.
 */
export function verifyRpcCarrierEnvelope(value: unknown, secret: string | Uint8Array): Carrier | undefined {
  if (!isRpcCarrierEnvelope(value)) return undefined;
  const keyBytes = secretToBytes(secret, "rpcCarrierSecret");
  const expected = hmacSha256Hex(keyBytes, canonicalCarrierInput(value.carrier));
  if (!constantTimeEqual(value.mac, expected)) return undefined;
  return value.carrier;
}

/**
 * Strips a trailing authenticated RpcCarrierEnvelope from args if and only if its HMAC verifies
 * against secret. Unsigned, malformed, or forged envelopes are ignored and left untouched in args.
 */
export function stripRpcCarrierFromArgs(
  args: readonly unknown[],
  secret: string | Uint8Array,
): {
  readonly args: unknown[];
  readonly carrier: Carrier | undefined;
} {
  const keyBytes = secretToBytes(secret, "rpcCarrierSecret");
  if (args.length > 0) {
    const last = args[args.length - 1];
    const verified = verifyRpcCarrierEnvelope(last, keyBytes);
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
