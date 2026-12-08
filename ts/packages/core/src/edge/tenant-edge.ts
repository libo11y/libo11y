/**
 * Fetch-standard HTTP edge helpers for tenant routing: TrustBoundary and stripTenantBaggage.
 * Hosted under @libo11y/core/edge so @libo11y/core's platform-neutral root stays free of Fetch globals.
 */
import { stripBaggageHeader } from "../tenant.ts";

/** Trust boundary of an HTTP entry point: `"public"` strips inbound tenant baggage; `"internal"` keeps it. */
export type TrustBoundary = "public" | "internal" | ((request: Request) => "public" | "internal");

/**
 * Returns request with any inbound W3C baggage entry for attribute removed from its `baggage`
 * header. Returns request untouched (zero allocation) when the header does not contain attribute.
 */
export function stripTenantBaggage(request: Request, attribute: string): Request {
  if (attribute === "") return request;
  const raw = request.headers.get("baggage");
  if (raw === null) return request;
  const next = stripBaggageHeader(raw, attribute);
  if (next === raw) return request;
  const headers = new Headers(request.headers);
  if (next === undefined) headers.delete("baggage");
  else headers.set("baggage", next);
  return new Request(request, { headers });
}
