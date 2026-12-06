/**
 * Detached trace context propagation (Carrier, captureContext, parseCarrier, serializeCarrier,
 * startLinkedSpan, linksFromCarriers), matching Go's go/detached.go byte for byte.
 *
 * A Carrier serializes to a URL-encoded query string ("baggage=...&traceparent=...&tracestate=...")
 * using Go's url.Values.Encode() byte table so serialized carriers round-trip identically across
 * Go, TypeScript, Zig, Python, C, Rust, Ruby, Java, and .NET.
 */
import {
  type BaggageEntry,
  baggageEntryMetadataFromString,
  type Context,
  context,
  isSpanContextValid,
  type Link,
  propagation,
  type Span,
  type SpanContext,
  type SpanOptions,
  type TextMapSetter,
  type TraceState,
  trace,
} from "@opentelemetry/api";
import { invalidCarrierError } from "./errors.ts";
import { isTelemetryDisabled } from "./internal/disabled.ts";
import type { Telemetry } from "./telemetry.ts";
import { utf8Encode } from "./utf8.ts";
import { VERSION } from "./version.ts";
import { CORE_SCOPE } from "./violations.ts";

/** Maximum UTF-8 byte length of a serialized Carrier (32 KiB, matching Go maxCarrierText). */
export const MAX_CARRIER_BYTES: number = 32 * 1024;

const MAX_BAGGAGE_MEMBERS = 64;
const MAX_BAGGAGE_BYTES = 8192;
const MAX_TRACESTATE_MEMBERS = 32;

const CARRIER_TRACEPARENT = "traceparent";
const CARRIER_TRACESTATE = "tracestate";
const CARRIER_BAGGAGE = "baggage";

const MAP_SETTER: TextMapSetter<Record<string, string>> = {
  set: (carrier, key, value) => {
    carrier[key] = value;
  },
};

/**
 * Captured trace context of one operation for durable handoff (jobs, outbox rows, queues).
 * An empty `traceparent` represents the zero Carrier (nothing captured).
 */
export interface Carrier {
  readonly traceparent: string;
  readonly tracestate?: string;
  readonly baggage?: string;
}

/** The zero Carrier: nothing captured; serializes to "". */
export const ZERO_CARRIER: Carrier = Object.freeze({ traceparent: "" });

/** Reports whether carrier holds no captured trace context. */
export function isZeroCarrier(carrier: Carrier | null | undefined): boolean {
  return carrier === undefined || carrier === null || carrier.traceparent === "";
}

const HEX_2 = /^[0-9a-f]{2}$/;
const HEX_16 = /^[0-9a-f]{16}$/;
const HEX_32 = /^[0-9a-f]{32}$/;
const ALL_ZERO_16 = "0000000000000000";
const ALL_ZERO_32 = "00000000000000000000000000000000";

// W3C Trace Context Level 1/2 tracestate key syntax (matching Go trace.ParseTraceState).
const TS_SIMPLE_KEY = /^[a-z][a-z0-9_\-*/]{0,255}$/;
const TS_TENANT_KEY = /^[a-z0-9][a-z0-9_\-*/]{0,240}$/;
const TS_SYSTEM_KEY = /^[a-z][a-z0-9_\-*/]{0,13}$/;

function isValidTraceStateKey(key: string): boolean {
  const at = key.indexOf("@");
  if (at < 0) return TS_SIMPLE_KEY.test(key);
  if (key.indexOf("@", at + 1) >= 0) return false;
  return TS_TENANT_KEY.test(key.slice(0, at)) && TS_SYSTEM_KEY.test(key.slice(at + 1));
}

function isValidTraceStateValue(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  if (value.charCodeAt(value.length - 1) === 0x20) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e || c === 0x2c || c === 0x3d) return false;
  }
  return true;
}

// Strips HTTP optional whitespace (OWS: space 0x20 and horizontal tab 0x09) only in O(n).
function trimOws(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end) {
    const c = s.charCodeAt(start);
    if (c !== 0x20 && c !== 0x09) break;
    start++;
  }
  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (c !== 0x20 && c !== 0x09) break;
    end--;
  }
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

// Strict Go trace.ParseTraceState: all-or-nothing, no 512-byte truncation, max 32 members, no duplicates.
function parseTraceStateEntries(raw: string | undefined): [string, string][] | undefined {
  if (raw === undefined || raw === "") return [];
  const entries: [string, string][] = [];
  const seen = new Set<string>();
  for (const seg of raw.split(",")) {
    // Match Go trace.ParseTraceState: skip only exact empty segments (""), not whitespace-only ones.
    if (seg === "") continue;
    const trimmed = trimOws(seg);
    if (trimmed === "") return undefined;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return undefined;
    const key = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1);
    if (!isValidTraceStateKey(key) || !isValidTraceStateValue(value)) return undefined;
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (entries.length >= MAX_TRACESTATE_MEMBERS) return undefined;
    entries.push([key, value]);
  }
  return entries;
}

// Lightweight TraceState preserving Go's full (untruncated) validated tracestate entries.
class FullTraceState implements TraceState {
  private readonly entries: readonly (readonly [string, string])[];

  constructor(entries: readonly (readonly [string, string])[]) {
    this.entries = entries;
  }

  set(key: string, value: string): TraceState {
    if (!isValidTraceStateKey(key) || !isValidTraceStateValue(value)) return this;
    const rest = this.entries.filter(([k]) => k !== key);
    return new FullTraceState([[key, value], ...rest.slice(0, MAX_TRACESTATE_MEMBERS - 1)]);
  }

  unset(key: string): TraceState {
    const next = this.entries.filter(([k]) => k !== key);
    return next.length === this.entries.length ? this : new FullTraceState(next);
  }

  get(key: string): string | undefined {
    for (const [k, v] of this.entries) {
      if (k === key) return v;
    }
    return undefined;
  }

  serialize(): string {
    return this.entries.map(([k, v]) => `${k}=${v}`).join(",");
  }
}

function parseTraceState(raw: string | undefined): TraceState | undefined {
  const entries = parseTraceStateEntries(raw);
  if (entries === undefined || entries.length === 0) return undefined;
  return new FullTraceState(entries);
}

// Strict Go propagation.TraceContext.extract for traceparent: lowercase hex only, no whitespace,
// version !== "ff", flags 00..03 and 4 fields (or exact trailing "-" empty 5th field matching Go
// strings.Cut) for version "00", flags masked to & 0x03 for 01..fe.
function parseTraceparent(
  raw: string,
): { readonly traceId: string; readonly spanId: string; readonly traceFlags: number } | undefined {
  const parts = raw.split("-");
  if (parts.length < 4) return undefined;
  const version = parts[0] as string;
  const traceId = parts[1] as string;
  const spanId = parts[2] as string;
  const flagsHex = parts[3] as string;

  if (!HEX_2.test(version) || version === "ff") return undefined;
  // Match Go propagation.TraceContext.extract (strings.Cut): v00 rejects non-empty extra fields
  // while accepting an exact trailing "-" with an empty 5th field.
  if (version === "00" && !(parts.length === 4 || (parts.length === 5 && parts[4] === ""))) {
    return undefined;
  }
  if (!HEX_32.test(traceId) || traceId === ALL_ZERO_32) return undefined;
  if (!HEX_16.test(spanId) || spanId === ALL_ZERO_16) return undefined;
  if (!HEX_2.test(flagsHex)) return undefined;

  const flagsNum = Number.parseInt(flagsHex, 16);
  if (version === "00" && (flagsNum & ~0x03) !== 0) return undefined;
  const traceFlags = flagsNum & 0x03;
  return { traceId, spanId, traceFlags };
}

function formatTraceparent(sc: SpanContext): string | undefined {
  if (!isSpanContextValid(sc)) return undefined;
  const traceId = sc.traceId.toLowerCase();
  const spanId = sc.spanId.toLowerCase();
  if (!HEX_32.test(traceId) || traceId === ALL_ZERO_32) return undefined;
  if (!HEX_16.test(spanId) || spanId === ALL_ZERO_16) return undefined;
  const flags = (sc.traceFlags & 0x03).toString(16).padStart(2, "0");
  return `00-${traceId}-${spanId}-${flags}`;
}

/**
 * Extracts the remote SpanContext from carrier, or undefined for a zero or invalid carrier.
 */
export function carrierSpanContext(carrier: Carrier | null | undefined): SpanContext | undefined {
  if (isZeroCarrier(carrier)) return undefined;
  const c = carrier as Carrier;
  const parsed = parseTraceparent(c.traceparent);
  if (parsed === undefined) return undefined;
  const traceState = parseTraceState(c.tracestate);
  return {
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    traceFlags: parsed.traceFlags,
    isRemote: true,
    ...(traceState === undefined ? {} : { traceState }),
  };
}

const UPPER_HEX = "0123456789ABCDEF";

function isGoQueryUnreserved(b: number): boolean {
  return (
    (b >= 0x61 && b <= 0x7a) || // a-z
    (b >= 0x41 && b <= 0x5a) || // A-Z
    (b >= 0x30 && b <= 0x39) || // 0-9
    b === 0x2d || // -
    b === 0x5f || // _
    b === 0x2e || // .
    b === 0x7e // ~
  );
}

// Exact Go net/url.QueryEscape: space -> '+', unreserved bytes untouched, all other UTF-8 bytes -> %XX.
function goQueryEscape(value: string): string {
  const bytes = utf8Encode(value);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (b === 0x20) {
      out += "+";
    } else if (isGoQueryUnreserved(b)) {
      out += String.fromCharCode(b);
    } else {
      out += `%${UPPER_HEX[b >> 4]}${UPPER_HEX[b & 0x0f]}`;
    }
  }
  return out;
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

function isUtf8Cont(b: number | undefined): b is number {
  return b !== undefined && (b & 0xc0) === 0x80;
}

// Decodes UTF-8 bytes using Go's utf8.DecodeRune rules: each invalid byte or truncated multi-byte
// sequence emits one U+FFFD and advances by 1 byte (unlike WHATWG TextDecoder, which collapses a
// truncated prefix like 0xE2 0x82 into a single U+FFFD).
function goUtf8ToString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i] as number;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = bytes[i + 1];
      if (isUtf8Cont(b1)) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
        i += 2;
        continue;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b1Ok =
        b1 !== undefined &&
        (b0 === 0xe0
          ? b1 >= 0xa0 && b1 <= 0xbf
          : b0 === 0xed
            ? b1 >= 0x80 && b1 <= 0x9f
            : b1 >= 0x80 && b1 <= 0xbf);
      if (b1Ok && isUtf8Cont(b2)) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
        i += 3;
        continue;
      }
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      const b1Ok =
        b1 !== undefined &&
        (b0 === 0xf0
          ? b1 >= 0x90 && b1 <= 0xbf
          : b0 === 0xf4
            ? b1 >= 0x80 && b1 <= 0x8f
            : b1 >= 0x80 && b1 <= 0xbf);
      if (b1Ok && isUtf8Cont(b2) && isUtf8Cont(b3)) {
        const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        out += String.fromCodePoint(cp);
        i += 4;
        continue;
      }
    }
    out += "\uFFFD";
    i += 1;
  }
  return out;
}

// Exact Go net/url.QueryUnescape raw bytes over UTF-8 input. Returns undefined on malformed % escapes.
function goQueryUnescapeBytes(raw: string): Uint8Array | undefined {
  const bytes: number[] = [];
  const src = utf8Encode(raw);
  for (let i = 0; i < src.length; i++) {
    const b = src[i] as number;
    if (b === 0x2b) {
      bytes.push(0x20);
    } else if (b === 0x25) {
      if (i + 2 >= src.length) return undefined;
      const hi = hexNibble(src[i + 1] as number);
      const lo = hexNibble(src[i + 2] as number);
      if (hi < 0 || lo < 0) return undefined;
      bytes.push((hi << 4) | lo);
      i += 2;
    } else {
      bytes.push(b);
    }
  }
  return Uint8Array.from(bytes);
}

// Exact Go net/url.PathUnescape + replaceInvalidUTF8Sequences (does not map '+' to space;
// decodes invalid UTF-8 bytes per Go utf8.DecodeRune).
function goPathUnescape(raw: string): string | undefined {
  const bytes: number[] = [];
  const src = utf8Encode(raw);
  for (let i = 0; i < src.length; i++) {
    const b = src[i] as number;
    if (b === 0x25) {
      if (i + 2 >= src.length) return undefined;
      const hi = hexNibble(src[i + 1] as number);
      const lo = hexNibble(src[i + 2] as number);
      if (hi < 0 || lo < 0) return undefined;
      bytes.push((hi << 4) | lo);
      i += 2;
    } else {
      bytes.push(b);
    }
  }
  return goUtf8ToString(Uint8Array.from(bytes));
}

interface ParsedQueryValue {
  readonly text: string;
  readonly rawBytes: number;
}

// Exact Go net/url.ParseQuery (keeps first value per key for Get semantics, rejects semicolons and bad % escapes).
// Retains raw unescaped byte length so downstream Go byte limits match len(string) before U+FFFD expansion.
function goParseQuery(query: string): Map<string, ParsedQueryValue> | undefined {
  const out = new Map<string, ParsedQueryValue>();
  for (const part of query.split("&")) {
    if (part === "") continue;
    if (part.includes(";")) return undefined;
    const eq = part.indexOf("=");
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
    const keyBytes = goQueryUnescapeBytes(rawKey);
    const valBytes = goQueryUnescapeBytes(rawVal);
    if (keyBytes === undefined || valBytes === undefined) return undefined;
    const key = goUtf8ToString(keyBytes);
    if (!out.has(key)) {
      out.set(key, { text: goUtf8ToString(valBytes), rawBytes: valBytes.byteLength });
    }
  }
  return out;
}

/**
 * Serializes carrier into the family-standard Go url.Values query string (sorted keys:
 * baggage, traceparent, tracestate). Returns "" for the zero Carrier.
 */
export function serializeCarrier(carrier: Carrier | null | undefined): string {
  if (isZeroCarrier(carrier)) return "";
  const c = carrier as Carrier;
  const parts: string[] = [];
  if (c.baggage !== undefined && c.baggage !== "") {
    parts.push(`${CARRIER_BAGGAGE}=${goQueryEscape(c.baggage)}`);
  }
  parts.push(`${CARRIER_TRACEPARENT}=${goQueryEscape(c.traceparent)}`);
  if (c.tracestate !== undefined && c.tracestate !== "") {
    parts.push(`${CARRIER_TRACESTATE}=${goQueryEscape(c.tracestate)}`);
  }
  return parts.join("&");
}

function makeCarrier(
  traceparent: string,
  tracestate: string | undefined,
  baggage: string | undefined,
): Carrier {
  return {
    traceparent,
    ...(tracestate !== undefined && tracestate !== "" ? { tracestate } : {}),
    ...(baggage !== undefined && baggage !== "" ? { baggage } : {}),
  };
}

// Builds a canonical W3C Carrier from sc and baggage, dropping tracestate then baggage if > 32 KiB.
function newCarrier(sc: SpanContext, bag: string | undefined): Carrier {
  const traceparent = formatTraceparent(sc);
  if (traceparent === undefined) return ZERO_CARRIER;
  const rawTraceState = sc.traceState?.serialize();
  let tracestate: string | undefined =
    rawTraceState !== undefined && rawTraceState !== "" ? rawTraceState : undefined;
  let baggage: string | undefined = bag === "" ? undefined : bag;

  let carrier = makeCarrier(traceparent, tracestate, baggage);
  if (serializeCarrier(carrier).length > MAX_CARRIER_BYTES) {
    tracestate = undefined;
    carrier = makeCarrier(traceparent, tracestate, baggage);
  }
  if (serializeCarrier(carrier).length > MAX_CARRIER_BYTES) {
    baggage = undefined;
    carrier = makeCarrier(traceparent, tracestate, baggage);
  }
  return carrier;
}

// RFC 7230 token characters (W3C Baggage key).
const BAGGAGE_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isValidBaggageOctets(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    const ok =
      c === 0x21 ||
      (c >= 0x23 && c <= 0x2b) ||
      (c >= 0x2d && c <= 0x3a) ||
      (c >= 0x3c && c <= 0x5b) ||
      (c >= 0x5d && c <= 0x7e);
    if (!ok) return false;
  }
  return true;
}

interface ParsedBaggageMember {
  readonly raw: string;
  readonly key: string;
  readonly decodedValue: string;
  readonly metadataRaw: string | undefined;
  /** Canonical identity matching Go's baggage.Member.String() (re-encoded value + normalized raw properties). */
  readonly canonical: string;
  readonly canonicalBytes: number;
}

// Re-encodes a decoded baggage value as Go's baggage.Member.String() does (percent-encoding
// anything outside W3C baggage-octet or '%' itself).
function encodeBaggageValue(decoded: string): string {
  const bytes = utf8Encode(decoded);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    const unescaped =
      b === 0x21 ||
      (b >= 0x23 && b <= 0x2b && b !== 0x25) ||
      (b >= 0x2d && b <= 0x3a) ||
      (b >= 0x3c && b <= 0x5b) ||
      (b >= 0x5d && b <= 0x7e);
    if (unescaped) {
      out += String.fromCharCode(b);
    } else {
      out += `%${UPPER_HEX[b >> 4]}${UPPER_HEX[b & 0x0f]}`;
    }
  }
  return out;
}

// Exact Go unicode.IsSpace (used by Go strings.TrimSpace): includes U+0085 (NEL) and excludes U+FEFF (BOM).
function isGoSpaceCode(c: number): boolean {
  return (
    c === 0x20 ||
    (c >= 0x09 && c <= 0x0d) ||
    c === 0x85 ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function goTrimSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isGoSpaceCode(value.charCodeAt(start))) start++;
  while (end > start && isGoSpaceCode(value.charCodeAt(end - 1))) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function parseSingleBaggageMember(raw: string): ParsedBaggageMember | undefined {
  const semi = raw.indexOf(";");
  const keyVal = semi >= 0 ? raw.slice(0, semi) : raw;
  const propsRaw = semi >= 0 ? raw.slice(semi + 1) : undefined;
  const eq = keyVal.indexOf("=");
  if (eq < 0) return undefined;
  // Match Go v1.47 otel/baggage parseMember: member key/value use strings.TrimSpace, while
  // property fields (parsePropertyFields/skipSpace below) strip HTTP OWS (' ' and '\t') only.
  const key = goTrimSpace(keyVal.slice(0, eq));
  const value = goTrimSpace(keyVal.slice(eq + 1));
  if (key === "" || !BAGGAGE_TOKEN.test(key)) return undefined;
  if (!isValidBaggageOctets(value)) return undefined;

  // Match Go url.PathUnescape + replaceInvalidUTF8Sequences (per-byte utf8.DecodeRune).
  const decodedValue = goPathUnescape(value);
  if (decodedValue === undefined) return undefined;

  let metadataRaw: string | undefined;
  let canonicalProps = "";
  if (propsRaw !== undefined) {
    const propParts = propsRaw.split(";");
    const cleanProps: string[] = [];
    const rawProps: string[] = [];
    for (const p of propParts) {
      // Match Go otel/baggage normalizeMetadata: skip only exact empty segments (""),
      // never whitespace-only segments like " ". Property fields allow HTTP OWS (' ', '\t') only.
      if (p === "") continue;
      const trimmed = trimOws(p);
      if (trimmed === "") return undefined;
      const peq = trimmed.indexOf("=");
      if (peq < 0) {
        if (!BAGGAGE_TOKEN.test(trimmed)) return undefined;
        cleanProps.push(trimmed);
      } else {
        const pk = trimOws(trimmed.slice(0, peq));
        const pv = trimOws(trimmed.slice(peq + 1));
        if (pk === "" || !BAGGAGE_TOKEN.test(pk)) return undefined;
        if (!isValidBaggageOctets(pv)) return undefined;
        // Validate percent-escapes in property values too (Go rejects malformed %zz in properties).
        if (goPathUnescape(pv) === undefined) return undefined;
        cleanProps.push(`${pk}=${pv}`);
      }
      // Preserve raw non-empty property text verbatim (no trimming or percent re-encoding)
      // to match Go v1.47 otel/baggage Member.String() identity and byte accounting.
      rawProps.push(p);
    }
    if (rawProps.length > 0) {
      metadataRaw = cleanProps.join(";");
      canonicalProps = `;${rawProps.join(";")}`;
    }
  }

  const canonical = `${key}=${encodeBaggageValue(decodedValue)}${canonicalProps}`;
  return {
    raw,
    key,
    decodedValue,
    metadataRaw,
    canonical,
    canonicalBytes: utf8Encode(canonical).byteLength,
  };
}

interface ParsedBaggageResult {
  readonly allValid: boolean;
  readonly members: Map<string, ParsedBaggageMember>;
  readonly segments: readonly (ParsedBaggageMember | undefined)[];
}

// Mirrors go.opentelemetry.io/otel/baggage.Parse limits (8192 bytes whole, 64 members, 8192 kept bytes).
// Stops (breaks) once the 64-member or 8192-byte limit is reached so later duplicates never overwrite.
function parseW3cBaggage(bag: string, rawBytes?: number): ParsedBaggageResult {
  if (bag === "") return { allValid: true, members: new Map(), segments: [] };
  if ((rawBytes ?? utf8Encode(bag).byteLength) > MAX_BAGGAGE_BYTES) {
    return { allValid: false, members: new Map(), segments: [] };
  }
  const rawSegments = bag.split(",");
  const segments: (ParsedBaggageMember | undefined)[] = [];
  const members = new Map<string, ParsedBaggageMember>();
  let allValid = true;
  let totalBytes = 0;

  for (const raw of rawSegments) {
    if (members.size >= MAX_BAGGAGE_MEMBERS) {
      allValid = false;
      break;
    }
    const parsed = parseSingleBaggageMember(raw);
    if (parsed === undefined) {
      allValid = false;
      segments.push(undefined);
      continue;
    }
    const existing = members.get(parsed.key);
    if (existing !== undefined) {
      const nextBytes = totalBytes - existing.canonicalBytes + parsed.canonicalBytes;
      if (nextBytes > MAX_BAGGAGE_BYTES) {
        allValid = false;
        break;
      }
      members.set(parsed.key, parsed);
      totalBytes = nextBytes;
      segments.push(parsed);
      continue;
    }
    const added = parsed.canonicalBytes + (members.size > 0 ? 1 : 0);
    if (totalBytes + added > MAX_BAGGAGE_BYTES) {
      allValid = false;
      break;
    }
    members.set(parsed.key, parsed);
    totalBytes += added;
    segments.push(parsed);
  }

  return { allValid, members, segments };
}

// Matches go/detached.go validBaggage: returns bag unmodified when Parse succeeds without error;
// otherwise keeps the surviving members in their original order (last duplicate wins).
function validBaggage(bag: string | undefined, rawBytes?: number): string | undefined {
  if (bag === undefined || bag === "") return undefined;
  const parsed = parseW3cBaggage(bag, rawBytes);
  if (parsed.allValid) return bag;
  if (parsed.members.size === 0) return undefined;

  const kept: string[] = [];
  const seen = new Set<string>();
  for (const seg of parsed.segments) {
    if (seg === undefined) continue;
    const winner = parsed.members.get(seg.key);
    if (winner === undefined || seen.has(seg.key) || winner.canonical !== seg.canonical) continue;
    seen.add(seg.key);
    kept.push(seg.raw);
  }
  return kept.length === 0 ? undefined : kept.join(",");
}

function restoreBaggage(ctx: Context, bag: string | undefined): Context {
  if (bag === undefined || bag === "") return ctx;
  const parsed = parseW3cBaggage(bag);
  if (parsed.members.size === 0) return ctx;
  let merged = propagation.getBaggage(ctx) ?? propagation.createBaggage();
  for (const member of parsed.members.values()) {
    const entry: BaggageEntry =
      member.metadataRaw === undefined
        ? { value: member.decodedValue }
        : { value: member.decodedValue, metadata: baggageEntryMetadataFromString(member.metadataRaw) };
    merged = merged.setEntry(member.key, entry);
  }
  return propagation.setBaggage(ctx, merged);
}

/**
 * Captures the active span context and egress-filtered baggage into a Carrier.
 * Returns ZERO_CARRIER if ctx has no valid SpanContext or telemetry is disabled/inert.
 *
 * traceparent and tracestate are always serialized directly via canonical W3C formatting
 * independent of telemetry.propagator; telemetry.propagator (or the global propagator when
 * telemetry is omitted) is used solely to extract egress-filtered baggage.
 */
export function captureContext(telemetry?: Telemetry, ctx: Context = context.active()): Carrier {
  if (telemetry !== undefined && isTelemetryDisabled(telemetry)) return ZERO_CARRIER;
  const sc = trace.getSpanContext(ctx);
  if (sc === undefined || !isSpanContextValid(sc)) return ZERO_CARRIER;
  const out: Record<string, string> = {};
  const prop = telemetry?.propagator ?? propagation;
  prop.inject(ctx, out, MAP_SETTER);
  return newCarrier(sc, out[CARRIER_BAGGAGE]);
}

function parseCarrierInternal(text: string | null | undefined): Carrier | Error {
  if (text === undefined || text === null || text === "") return ZERO_CARRIER;
  const byteLength = utf8Encode(text).byteLength;
  if (byteLength > MAX_CARRIER_BYTES) {
    return invalidCarrierError(`${byteLength} bytes exceeds the ${MAX_CARRIER_BYTES} byte limit`);
  }
  const query = goParseQuery(text);
  if (query === undefined) {
    return invalidCarrierError("malformed query string");
  }
  const traceparent = query.get(CARRIER_TRACEPARENT)?.text;
  if (traceparent === undefined || traceparent === "") {
    return invalidCarrierError("no valid traceparent");
  }
  const tracestate = query.get(CARRIER_TRACESTATE)?.text;
  const sc = carrierSpanContext(makeCarrier(traceparent, tracestate, undefined));
  if (sc === undefined) {
    return invalidCarrierError("no valid traceparent");
  }
  const bagEntry = query.get(CARRIER_BAGGAGE);
  return newCarrier(sc, validBaggage(bagEntry?.text, bagEntry?.rawBytes));
}

/**
 * Parses serialized Carrier text. Empty/nullish input returns ZERO_CARRIER; invalid input
 * returns undefined (use parseCarrierStrict to throw O11yError("INVALID_CARRIER")).
 */
export function parseCarrier(text: string | null | undefined): Carrier | undefined {
  const res = parseCarrierInternal(text);
  return res instanceof Error ? undefined : res;
}

/**
 * Parses serialized Carrier text, throwing O11yError("INVALID_CARRIER") on malformed input.
 * Empty/nullish input returns ZERO_CARRIER.
 */
export function parseCarrierStrict(text: string | null | undefined): Carrier {
  const res = parseCarrierInternal(text);
  if (res instanceof Error) throw res;
  return res;
}

/** Options for {@link startLinkedSpan}. */
export interface StartLinkedSpanOptions extends SpanOptions {
  /** Caller context whose ambient baggage is preserved. Defaults to context.active(). */
  readonly context?: Context;
}

/**
 * Starts a new root span linked to carrier's captured SpanContext, preserving the caller's ambient
 * baggage while merging carrier baggage (carrier keys overwrite matching caller keys).
 * A zero or undefined carrier starts an unlinked root span.
 */
export function startLinkedSpan(
  telemetry: Telemetry | undefined,
  carrier: Carrier | null | undefined,
  name: string,
  options?: StartLinkedSpanOptions,
): { readonly context: Context; readonly span: Span } {
  const { context: callerCtx, links: extraLinks, ...restOptions } = options ?? {};
  const baseCtx = callerCtx ?? context.active();
  const withBaggage = restoreBaggage(baseCtx, carrier?.baggage);
  // Strip only the active span so even a no-op tracer that ignores root: true cannot inherit it.
  const rootCtx = trace.deleteSpan(withBaggage);

  const sc = carrierSpanContext(carrier);
  const links: Link[] = [...(sc === undefined ? [] : [{ context: sc }]), ...(extraLinks ?? [])];
  const spanOptions: SpanOptions = {
    ...restOptions,
    root: true,
    ...(links.length > 0 ? { links } : {}),
  };
  const tp = telemetry?.tracerProvider ?? trace.getTracerProvider();
  const span = tp.getTracer(CORE_SCOPE, VERSION).startSpan(name, spanOptions, rootCtx);
  return { context: trace.setSpan(rootCtx, span), span };
}

/**
 * Extracts valid SpanContexts from carriers as OpenTelemetry Links, deduplicated by
 * `${traceId}:${spanId}` in first-seen order.
 */
export function linksFromCarriers(carriers: Iterable<Carrier | null | undefined>): Link[] {
  const links: Link[] = [];
  const seen = new Set<string>();
  for (const carrier of carriers) {
    const sc = carrierSpanContext(carrier);
    if (sc === undefined) continue;
    const key = `${sc.traceId}:${sc.spanId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ context: sc });
  }
  return links;
}
