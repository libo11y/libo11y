/**
 * Fetch-standard HTTP edge helpers for inbound baggage: TrustBoundary and stripBaggageFromRequest.
 * Hosted under @libo11y/core/edge so @libo11y/core's platform-neutral root stays free of Fetch globals.
 */
import { stripBaggageHeader } from "../baggage-attributes.ts";

/**
 * Trust boundary of an HTTP entry point. `"public"` strips the allowlisted baggage keys from
 * inbound requests; `"internal"` keeps them. A function classifies each request.
 */
export type TrustBoundary = "public" | "internal" | ((request: Request) => "public" | "internal");

/**
 * Returns request with every inbound W3C baggage list member whose key is in keys removed from its
 * `baggage` header, keeping all other members. Returns request itself when nothing matched.
 */
export function stripBaggageFromRequest(request: Request, keys: readonly string[]): Request {
  if (keys.length === 0) return request;
  const raw = request.headers.get("baggage");
  if (raw === null) return request;
  const next = stripBaggageHeader(raw, keys);
  if (next === raw) return request;
  const headers = new Headers(request.headers);
  if (next === undefined) headers.delete("baggage");
  else headers.set("baggage", next);
  return new Request(request, { headers });
}
