/**
 * The OTEL_* variables of a Worker. A Worker has no process environment: its variables and secrets
 * arrive as the env bindings object each handler receives, beside bindings that are not strings
 * (KV namespaces, service bindings, Durable Object namespaces). The string-valued OTEL_* keys of
 * that object are the standard variables; nothing else is read.
 */
import { parseOtlpHeaders } from "@libo11y/core/internal";

/** The OTEL_* variables, as core's Platform.env returns them. */
export type OtelEnv = Readonly<Record<string, string | undefined>>;

/** Picks the string-valued OTEL_* keys of a Worker's env bindings. Any other key is ignored. */
export function otelEnv(bindings: Readonly<Record<string, unknown>> | undefined): OtelEnv {
  const out: Record<string, string> = {};
  if (bindings === undefined || bindings === null || typeof bindings !== "object") return out;
  let keys: string[];
  try {
    keys = Object.keys(bindings);
  } catch {
    return out;
  }
  for (const key of keys) {
    if (!key.startsWith("OTEL_")) continue;
    try {
      const value = bindings[key];
      if (typeof value === "string") out[key] = value;
    } catch {
      // A binding whose getter throws contributes nothing.
    }
  }
  return out;
}

/**
 * Parses a W3C-baggage-style key=value list, as OTEL_EXPORTER_OTLP_HEADERS and
 * OTEL_RESOURCE_ATTRIBUTES use: comma-separated pairs, percent-decoded, whitespace trimmed. A
 * malformed pair is skipped.
 */
export function parseKeyValues(raw: string | undefined): Record<string, string> {
  return parseOtlpHeaders(raw, "standard");
}
