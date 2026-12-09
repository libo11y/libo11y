/**
 * Baggage-to-attribute stamping, baggage helpers, and inbound baggage stripping.
 *
 * Applications list W3C Baggage keys in `TelemetryOptions.baggageAttributes` (for example
 * `["app.tenant"]`). When one of those keys is present in the active OpenTelemetry context's
 * baggage, its value is copied as an attribute of the same name onto every span started, log
 * record emitted, and synchronous metric data point recorded in that context. Keys not on the list
 * are never copied. This follows the OpenTelemetry contrib `BaggageSpanProcessor` pattern and
 * extends it to log records and metric data points.
 *
 * Baggage itself is ordinary OpenTelemetry baggage: `withBaggage` sets entries on the active
 * context, and the configured TextMapPropagator carries them on every outbound hop. Because any
 * caller can send a `baggage` header, public entry points strip the allowlisted keys from inbound
 * requests (`stripBaggageHeader`, `stripBaggageFromContext`) before anything reads them.
 */
import { type Context, context, propagation } from "@opentelemetry/api";
import type { Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import type { Telemetry } from "./telemetry.ts";

// RFC 7230 token characters, the characters a W3C Baggage key may use.
const BAGGAGE_KEY_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const GLOBAL_BAGGAGE_ATTRIBUTES: unique symbol = Symbol.for("libo11y.baggageAttributes") as never;

const telemetryBaggageAttributes = new WeakMap<Telemetry, readonly string[]>();

const NONE: readonly string[] = Object.freeze([]);

/** Reports whether value is a non-empty RFC 7230 token, which a W3C Baggage key must be. */
export function isValidBaggageKey(value: unknown): value is string {
  return typeof value === "string" && value !== "" && BAGGAGE_KEY_TOKEN.test(value);
}

/** Records the configured baggageAttributes for a Telemetry handle. */
export function registerBaggageAttributes(telemetry: Telemetry, keys: readonly string[]): void {
  telemetryBaggageAttributes.set(telemetry, keys);
}

/** Records the global setup()'s baggageAttributes on globalThis. undefined clears them on shutdown. */
export function setGlobalBaggageAttributes(keys: readonly string[] | undefined): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (keys === undefined || keys.length === 0) delete g[GLOBAL_BAGGAGE_ATTRIBUTES];
  else g[GLOBAL_BAGGAGE_ATTRIBUTES] = keys;
}

/**
 * Returns the baggageAttributes configured on telemetry, or on the global setup() when telemetry is
 * omitted. Returns an empty list when none are configured.
 */
export function getBaggageAttributes(telemetry?: Telemetry): readonly string[] {
  if (telemetry !== undefined) return telemetryBaggageAttributes.get(telemetry) ?? NONE;
  const value = (globalThis as unknown as Record<symbol, unknown>)[GLOBAL_BAGGAGE_ATTRIBUTES];
  return Array.isArray(value) ? (value as readonly string[]) : NONE;
}

/**
 * Returns ctx with each entry of entries set in its W3C baggage. An entry whose value is undefined
 * or the empty string removes that key. Other baggage entries are kept.
 */
export function setBaggageEntries(
  ctx: Context,
  entries: Readonly<Record<string, string | undefined>>,
): Context {
  let bag = propagation.getBaggage(ctx) ?? propagation.createBaggage();
  for (const [key, value] of Object.entries(entries)) {
    bag = value === undefined || value === "" ? bag.removeEntry(key) : bag.setEntry(key, { value });
  }
  return bag.getAllEntries().length === 0 ? propagation.deleteBaggage(ctx) : propagation.setBaggage(ctx, bag);
}

/**
 * Runs fn (sync or returning a Promise) in a context whose W3C baggage has entries set. An entry
 * whose value is undefined or the empty string removes that key for the duration of fn. The
 * configured propagator sends the baggage on outbound calls made inside fn, and every key listed in
 * `baggageAttributes` is copied onto the spans, log records, and metric data points recorded there.
 */
export function withBaggage<T>(entries: Readonly<Record<string, string | undefined>>, fn: () => T): T {
  return context.with(setBaggageEntries(context.active(), entries), fn);
}

/** Returns the value of one W3C baggage entry in ctx (default: the active context), or undefined. */
export function getBaggageValue(key: string, ctx: Context = context.active()): string | undefined {
  const value = propagation.getBaggage(ctx)?.getEntry(key)?.value;
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Runs fn with the baggage entry key set to tenant. A thin helper over `withBaggage` for the common
 * case of one tenant key: `withTenant("app.tenant", "org_123", fn)` equals
 * `withBaggage({ "app.tenant": "org_123" }, fn)`. List the key in `baggageAttributes` to stamp it on
 * telemetry. Passing undefined or the empty string removes the key for the duration of fn.
 */
export function withTenant<T>(key: string, tenant: string | undefined, fn: () => T): T {
  return withBaggage({ [key]: tenant }, fn);
}

/** Returns the active value of the baggage entry key, as `getBaggageValue(key)` does. */
export function currentTenant(key: string): string | undefined {
  return getBaggageValue(key);
}

/**
 * Returns the allowlisted baggage entries present in ctx, keyed by baggage key, or undefined when
 * none of keys is present. Entries with an empty value are skipped.
 */
export function baggageAttributesOf(
  ctx: Context,
  keys: readonly string[],
): Record<string, string> | undefined {
  if (keys.length === 0) return undefined;
  const bag = propagation.getBaggage(ctx);
  if (bag === undefined) return undefined;
  let out: Record<string, string> | undefined;
  for (const key of keys) {
    const value = bag.getEntry(key)?.value;
    if (value === undefined || value === "") continue;
    out ??= {};
    out[key] = value;
  }
  return out;
}

/**
 * Removes every W3C baggage list member whose key (raw or percent-decoded) is in keys from a raw
 * `baggage` header value, keeping all other members. Returns undefined when no member remains, and
 * the original string unchanged when no member matched.
 */
export function stripBaggageHeader(headerValue: string, keys: readonly string[]): string | undefined {
  if (headerValue === "") return undefined;
  if (keys.length === 0) return headerValue;
  const kept: string[] = [];
  let removed = false;
  for (const rawPart of headerValue.split(",")) {
    const part = rawPart.trim();
    if (part === "") continue;
    const eq = part.indexOf("=");
    if (eq > 0) {
      const rawKey = part.slice(0, eq).trim();
      let decodedKey = rawKey;
      if (rawKey.includes("%")) {
        try {
          decodedKey = decodeURIComponent(rawKey);
        } catch {
          // Malformed percent-encoding stays as rawKey.
        }
      }
      if (keys.includes(rawKey) || keys.includes(decodedKey)) {
        removed = true;
        continue;
      }
    }
    kept.push(part);
  }
  if (!removed) return headerValue;
  return kept.length === 0 ? undefined : kept.join(", ");
}

/** Returns ctx with every baggage entry whose key is in keys removed, keeping all other entries. */
export function stripBaggageFromContext(ctx: Context, keys: readonly string[]): Context {
  if (keys.length === 0) return ctx;
  const bag = propagation.getBaggage(ctx);
  if (bag === undefined) return ctx;
  let next = bag;
  for (const key of keys) {
    if (next.getEntry(key) !== undefined) next = next.removeEntry(key);
  }
  if (next === bag) return ctx;
  return next.getAllEntries().length === 0
    ? propagation.deleteBaggage(ctx)
    : propagation.setBaggage(ctx, next);
}

/**
 * Copies allowlisted W3C baggage entries from the parent context onto every span as it starts, as
 * the OpenTelemetry contrib `BaggageSpanProcessor` does with a key predicate.
 */
export class BaggageAttributeSpanProcessor implements SpanProcessor {
  private readonly keys: readonly string[];

  constructor(keys: readonly string[]) {
    this.keys = keys;
  }

  onStart(span: Span, parentContext: Context): void {
    const attrs = baggageAttributesOf(parentContext, this.keys);
    if (attrs !== undefined) span.setAttributes(attrs);
  }

  onEnd(): void {}

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
