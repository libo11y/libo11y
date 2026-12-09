/**
 * Tenant routing context, W3C baggage propagation, and edge stripping.
 *
 * Applications configure a generic `tenantAttribute` (for example `"acme.tenant"`) on
 * `TelemetryOptions`. Work inside `withTenant` carries that tenant in W3C baggage on the
 * active OpenTelemetry context so every span, log record, and metric data point recorded inside
 * the context is stamped with the attribute, and outgoing calls (fetch, service bindings, Durable
 * Object stubs, and detached queue Carriers) propagate it automatically.
 *
 * At public edge entry points (`trustBoundary: "public"`), `stripTenantBaggage` and
 * `stripTenantFromContext` remove any inbound baggage entry for the tenant attribute before
 * anything reads it, preventing untrusted clients from choosing a tenant.
 */
import { type Context, context, createContextKey, propagation } from "@opentelemetry/api";
import type { Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import type { Telemetry } from "./telemetry.ts";

/** Options for `withTenant` and `currentTenant`. */
export interface WithTenantOptions {
  /** Explicit telemetry handle whose configured tenantAttribute to use. Defaults to global setup()'s. */
  readonly telemetry?: Telemetry;
  /** Explicit tenant attribute key, overriding telemetry and global configuration. */
  readonly attribute?: string;
}

// RFC 7230 token characters allowed in W3C Baggage keys (covers dotted snake_case attribute names).
const BAGGAGE_KEY_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const GLOBAL_TENANT_ATTR_SYMBOL: unique symbol = Symbol.for("libo11y.tenantAttribute") as never;
const TENANT_FALLBACK_KEY: symbol = createContextKey("libo11y.tenant.fallback");
const TENANT_CLEARED: unique symbol = Symbol.for("libo11y.tenant.cleared") as never;

const telemetryTenantAttributes = new WeakMap<Telemetry, string>();

/** Reports whether value is a non-empty, W3C-baggage-safe tenant attribute key. */
export function isValidTenantAttribute(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed !== "" && BAGGAGE_KEY_TOKEN.test(trimmed);
}

/** Records the configured tenantAttribute for a Telemetry handle. */
export function registerTenantAttribute(telemetry: Telemetry, attribute: string): void {
  telemetryTenantAttributes.set(telemetry, attribute);
}

/** Returns the configured tenantAttribute for telemetry, or the global setup()'s when omitted. */
export function getTenantAttribute(telemetry?: Telemetry): string | undefined {
  if (telemetry !== undefined) return telemetryTenantAttributes.get(telemetry);
  return getGlobalTenantAttribute();
}

/** Records the global setup()'s tenantAttribute on globalThis (cleared on shutdown). */
export function setGlobalTenantAttribute(attribute: string | undefined): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (attribute === undefined) delete g[GLOBAL_TENANT_ATTR_SYMBOL];
  else g[GLOBAL_TENANT_ATTR_SYMBOL] = attribute;
}

/** Returns the global setup()'s configured tenantAttribute, if any. */
export function getGlobalTenantAttribute(): string | undefined {
  const value = (globalThis as unknown as Record<symbol, unknown>)[GLOBAL_TENANT_ATTR_SYMBOL];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Resolves the effective tenant attribute key from options, telemetry, or global setup(). */
export function resolveTenantAttribute(options?: WithTenantOptions): string | undefined {
  if (options?.attribute !== undefined) {
    const trimmed = options.attribute.trim();
    if (trimmed !== "") return trimmed;
  }
  if (options?.telemetry !== undefined) {
    return telemetryTenantAttributes.get(options.telemetry);
  }
  return getGlobalTenantAttribute();
}

function normalizeTenantValue(tenant: string | undefined): string | undefined {
  if (tenant === undefined) return undefined;
  const trimmed = tenant.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Returns a derived Context with tenant set (or cleared when tenant is undefined/blank).
 * When attribute is known, updates W3C baggage directly and clears any fallback marker; otherwise
 * records the tenant in an internal fallback key consumed by spans, logs, metrics, and egress
 * propagation once a Telemetry with tenantAttribute handles it.
 */
export function applyTenantToContext(
  ctx: Context,
  tenant: string | undefined,
  attribute: string | undefined,
): Context {
  const normalized = normalizeTenantValue(tenant);
  if (attribute !== undefined) {
    const existing = propagation.getBaggage(ctx);
    const updated =
      normalized === undefined
        ? existing?.removeEntry(attribute)
        : (existing ?? propagation.createBaggage()).setEntry(attribute, { value: normalized });
    const withBag =
      updated === undefined || updated.getAllEntries().length === 0
        ? propagation.deleteBaggage(ctx)
        : propagation.setBaggage(ctx, updated);
    return withBag.deleteValue(TENANT_FALLBACK_KEY);
  }
  return ctx.setValue(TENANT_FALLBACK_KEY, normalized ?? TENANT_CLEARED);
}

/**
 * Reads the active tenant value for tenantAttribute from ctx, returning undefined when no tenant
 * is active or when the tenant was explicitly cleared.
 */
export function resolveTenant(ctx: Context, tenantAttribute: string): string | undefined {
  const fallback = ctx.getValue(TENANT_FALLBACK_KEY);
  if (fallback === TENANT_CLEARED) return undefined;
  if (typeof fallback === "string") {
    const trimmed = fallback.trim();
    if (trimmed !== "") return trimmed;
  }
  const entry = propagation.getBaggage(ctx)?.getEntry(tenantAttribute)?.value;
  if (entry === undefined) return undefined;
  const trimmed = entry.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Runs fn (sync or returning a Promise) inside a tenant routing context. Inside fn, every span,
 * log record, and metric data point recorded by a Telemetry configured with `tenantAttribute` is
 * stamped with that attribute, and outgoing calls propagate it as W3C baggage. Passing `undefined`
 * or an empty string clears the active tenant for the duration of fn.
 */
export function withTenant<T>(tenant: string | undefined, fn: () => T, options?: WithTenantOptions): T {
  const attribute = resolveTenantAttribute(options);
  const next = applyTenantToContext(context.active(), tenant, attribute);
  return context.with(next, fn);
}

/** Returns the active tenant in the current OpenTelemetry context, or undefined when none is set. */
export function currentTenant(options?: WithTenantOptions): string | undefined {
  const active = context.active();
  const attribute = resolveTenantAttribute(options);
  if (attribute !== undefined) return resolveTenant(active, attribute);
  const fallback = active.getValue(TENANT_FALLBACK_KEY);
  if (fallback === TENANT_CLEARED) return undefined;
  return typeof fallback === "string" && fallback.trim() !== "" ? fallback.trim() : undefined;
}

/**
 * Removes every W3C baggage member matching attribute (exact or percent-decoded key) from a raw
 * `baggage` header value, preserving all other members. Returns `undefined` when no members remain,
 * or the original string unchanged when attribute was not present.
 */
export function stripBaggageHeader(headerValue: string, attribute: string): string | undefined {
  if (headerValue === "" || attribute === "") return headerValue === "" ? undefined : headerValue;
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
      if (rawKey === attribute || decodedKey === attribute) {
        removed = true;
        continue;
      }
    }
    kept.push(part);
  }
  if (!removed) return headerValue;
  return kept.length === 0 ? undefined : kept.join(", ");
}

/** Returns ctx with any tenant baggage entry for attribute (and any fallback tenant) removed. */
export function stripTenantFromContext(ctx: Context, attribute: string): Context {
  let out = ctx.deleteValue(TENANT_FALLBACK_KEY);
  const bag = propagation.getBaggage(out);
  if (bag === undefined || bag.getEntry(attribute) === undefined) return out;
  const updated = bag.removeEntry(attribute);
  out =
    updated.getAllEntries().length === 0
      ? propagation.deleteBaggage(out)
      : propagation.setBaggage(out, updated);
  return out;
}

/** SpanProcessor that stamps the active tenant routing attribute onto every started span. */
export class TenantSpanProcessor implements SpanProcessor {
  private readonly attribute: string;

  constructor(attribute: string) {
    this.attribute = attribute;
  }

  onStart(span: Span, parentContext: Context): void {
    const tenant = resolveTenant(parentContext, this.attribute);
    if (tenant !== undefined) {
      span.setAttribute(this.attribute, tenant);
    }
  }

  onEnd(): void {}

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
