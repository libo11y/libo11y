/**
 * Bounded OTLP 2xx partial-success response inspection.
 *
 * Reads a response body up to a safe byte limit, deserializes it with the signal's OTLP serializer,
 * and logs partial-success rejections via diag.warn without failing the 2xx export.
 */
import { diag } from "@opentelemetry/api";
import type { ISerializer } from "@opentelemetry/otlp-transformer";
import type { OtlpSignal } from "./otlp-env.ts";

/** Default maximum OTLP response body size inspected for partialSuccess (4 MiB). */
export const MAX_PARTIAL_SUCCESS_BODY_BYTES: number = 4 * 1024 * 1024;

/** Partial-success summary extracted from a 2xx OTLP response. */
export interface PartialSuccessInfo {
  readonly rejected: number;
  readonly errorMessage?: string | undefined;
}

function parseRejectedCount(partial: Record<string, unknown>): number {
  for (const key of ["rejectedSpans", "rejectedDataPoints", "rejectedLogRecords"] as const) {
    const raw = partial[key];
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
    if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return 0;
}

/**
 * Reads a Response body up to maxBytes. Returns undefined if the body is absent, empty, exceeds
 * maxBytes (cancelling the stream), or fails to read. Never throws.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number = MAX_PARTIAL_SUCCESS_BODY_BYTES,
): Promise<Uint8Array | undefined> {
  const body = response.body;
  if (body == null || typeof body.getReader !== "function") return undefined;
  let reader: {
    read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
  try {
    reader = body.getReader();
  } catch {
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return undefined;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel.
    }
  }
  if (total === 0) return undefined;
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Deserializes a bounded 2xx OTLP response body and logs partialSuccess rejections through
 * diag.warn without failing the export. Returns the parsed partial-success details when present.
 */
export function inspectPartialSuccess<Response>(
  signal: OtlpSignal,
  status: number,
  data: Uint8Array | undefined,
  serializer: Pick<ISerializer<never, Response>, "deserializeResponse">,
  maxBytes: number = MAX_PARTIAL_SUCCESS_BODY_BYTES,
): PartialSuccessInfo | undefined {
  if (status < 200 || status > 299 || data === undefined || data.byteLength === 0) return undefined;
  if (data.byteLength > maxBytes) {
    diag.warn(
      `o11y: OTLP ${signal} export response exceeded ${maxBytes} bytes; skipping partialSuccess inspection`,
    );
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = serializer.deserializeResponse(data);
  } catch {
    // Malformed or empty 2xx response bodies never fail a 2xx export.
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const partial = (parsed as { partialSuccess?: unknown }).partialSuccess;
  if (typeof partial !== "object" || partial === null) return undefined;
  const record = partial as Record<string, unknown>;
  const rejected = parseRejectedCount(record);
  const rawMessage = record.errorMessage;
  const errorMessage =
    typeof rawMessage === "string" && rawMessage.trim() !== "" ? rawMessage.trim() : undefined;
  if (rejected <= 0 && errorMessage === undefined) return undefined;
  const detail = errorMessage === undefined ? "" : `: ${errorMessage}`;
  diag.warn(`o11y: OTLP ${signal} export partial success (status ${status}, rejected ${rejected}${detail})`);
  return errorMessage === undefined ? { rejected } : { rejected, errorMessage };
}
