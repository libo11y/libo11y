/**
 * Single-owner Cloudflare Workers, Durable Object, alarm, scheduled, and Queues span conventions
 * (OpenTelemetry semconv 1.41.0) plus the byte-aware queue Carrier codec and message batcher.
 *
 * Consumed by both @libo11y/workers (Promise/handler adapters) and @libo11y/effect (Effect.withSpan
 * combinators) so span names, kinds, attributes, and queue carrier rules live in one place.
 */
import { ATTR_DURABLE_OBJECT_CLASS } from "@libo11y/spec";
import { type Attributes, SpanKind } from "@opentelemetry/api";
import { type Carrier, isZeroCarrier, parseCarrier, serializeCarrier } from "../detached.ts";
import { utf8Encode } from "../utf8.ts";

/** Canonical span name, kind, and attributes produced by a convention builder. */
export interface SpanSpec {
  readonly name: string;
  readonly kind: SpanKind;
  readonly attributes: Attributes;
}

/** Options for {@link scheduledSpanSpec}. */
export interface ScheduledSpanOptions {
  /** Optional logical job name; defaults to the cron expression when omitted or empty. */
  readonly job?: string;
  /** Optional Unix timestamp in milliseconds for faas.time (ISO-8601). */
  readonly scheduledTime?: number;
}

/**
 * Semconv 1.41.0 span specification for a Cloudflare Durable Object RPC or method invocation.
 * Uses rpc.system.name and "<Class>/<method>" (never rpc.service or rpc.system).
 */
export function durableObjectSpanSpec(
  className: string,
  method: string,
  kind: SpanKind.SERVER | SpanKind.CLIENT,
): SpanSpec {
  const name = `${className}/${method}`;
  return {
    name,
    kind,
    attributes: {
      "rpc.system.name": "cloudflare_durable_object",
      "rpc.method": name,
      [ATTR_DURABLE_OBJECT_CLASS]: className,
    },
  };
}

/**
 * Semconv 1.41.0 span specification for a Cloudflare Workers Service Binding RPC invocation.
 * Uses rpc.system.name and "<Service>/<method>" (never rpc.service or rpc.system).
 */
export function serviceBindingRpcSpanSpec(
  serviceName: string,
  method: string,
  kind: SpanKind.SERVER | SpanKind.CLIENT,
): SpanSpec {
  const name = `${serviceName}/${method}`;
  return {
    name,
    kind,
    attributes: {
      "rpc.system.name": "cloudflare_workers_rpc",
      "rpc.method": name,
    },
  };
}

/** Attributes to enrich an existing span inside a Durable Object without opening a duplicate span. */
export function durableObjectEnrichAttributes(className: string): Attributes {
  return { [ATTR_DURABLE_OBJECT_CLASS]: className };
}

/** Span specification for a Durable Object alarm invocation (SpanKind.SERVER timer root). */
export function alarmSpanSpec(className: string, callbackName: string): SpanSpec {
  return {
    name: `${className} alarm ${callbackName}`,
    kind: SpanKind.SERVER,
    attributes: {
      [ATTR_DURABLE_OBJECT_CLASS]: className,
      "faas.trigger": "timer",
    },
  };
}

/** Span specification for a Cloudflare Workers scheduled/cron trigger (SpanKind.SERVER timer root). */
export function scheduledSpanSpec(cron: string, options?: ScheduledSpanOptions): SpanSpec {
  const label = options?.job !== undefined && options.job !== "" ? options.job : cron;
  const attributes: Attributes = {
    "faas.trigger": "timer",
    "faas.cron": cron,
  };
  if (options?.scheduledTime !== undefined && Number.isFinite(options.scheduledTime)) {
    const date = new Date(options.scheduledTime);
    if (!Number.isNaN(date.getTime())) {
      attributes["faas.time"] = date.toISOString();
    }
  }
  return {
    name: `scheduled ${label}`,
    kind: SpanKind.SERVER,
    attributes,
  };
}

/** Span specification for a Cloudflare Queues batch consumer invocation. */
export function queueBatchSpanSpec(queue: string, messageCount?: number): SpanSpec {
  return {
    name: `process ${queue}`,
    kind: SpanKind.CONSUMER,
    attributes: {
      "messaging.system": "cloudflare_queues",
      "messaging.operation.type": "process",
      "messaging.operation.name": "process",
      "messaging.destination.name": queue,
      "faas.trigger": "pubsub",
      ...(messageCount === undefined ? {} : { "messaging.batch.message_count": messageCount }),
    },
  };
}

/** Default JSON property name carrying the serialized detached Carrier in outbox/queue payloads. */
export const DEFAULT_CARRIER_FIELD = "_o11y";

/** Default per-message UTF-8 byte ceiling (headroom below Cloudflare Queues' 128 KB message cap). */
export const DEFAULT_QUEUE_MESSAGE_MAX_BYTES = 120_000;

/** Default aggregate batch UTF-8 byte ceiling (headroom below Cloudflare Queues' 256 KB batch cap). */
export const DEFAULT_QUEUE_BATCH_MAX_BYTES = 200_000;

/** Options for {@link attachQueueCarrier}. */
export interface AttachQueueCarrierOptions {
  /** Property name to attach the serialized Carrier under. Defaults to "_o11y". */
  readonly field?: string;
  /** Maximum UTF-8 JSON byte size allowed with the carrier attached. Defaults to 120_000. */
  readonly maxBytes?: number;
}

/**
 * Returns a shallow copy of payload with `[field]: serializeCarrier(carrier)` attached, or returns
 * payload unchanged when carrier is zero/nullish or attaching it would exceed maxBytes UTF-8 bytes
 * of serialized JSON.
 */
export function attachQueueCarrier<T extends Record<string, unknown>>(
  payload: T,
  carrier: Carrier | null | undefined,
  options?: AttachQueueCarrierOptions,
): T & Record<string, unknown> {
  if (isZeroCarrier(carrier)) return payload;
  const text = serializeCarrier(carrier);
  if (text === "") return payload;
  const field = options?.field ?? DEFAULT_CARRIER_FIELD;
  const maxBytes = options?.maxBytes ?? DEFAULT_QUEUE_MESSAGE_MAX_BYTES;
  const withCarrier: T & Record<string, unknown> = { ...payload, [field]: text };
  try {
    const encoded = JSON.stringify(withCarrier);
    if (encoded !== undefined && utf8Encode(encoded).byteLength <= maxBytes) {
      return withCarrier;
    }
  } catch {
    // Non-serializable payload: leave payload untouched rather than failing the event.
  }
  return payload;
}

/** Options for {@link extractQueueCarrier}. */
export interface ExtractQueueCarrierOptions {
  /** Property name carrying the serialized Carrier. Defaults to "_o11y". */
  readonly field?: string;
}

/**
 * Extracts and parses the detached Carrier from a queue message or outbox payload object.
 * Returns undefined when the field is absent, empty, non-string, or invalid.
 */
export function extractQueueCarrier(
  body: unknown,
  options?: ExtractQueueCarrierOptions,
): Carrier | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const field = options?.field ?? DEFAULT_CARRIER_FIELD;
  const raw = (body as Record<string, unknown>)[field];
  if (typeof raw !== "string" || raw === "") return undefined;
  const parsed = parseCarrier(raw);
  return parsed === undefined || isZeroCarrier(parsed) ? undefined : parsed;
}

/** Options for {@link batchQueueMessages}. */
export interface BatchQueueMessagesOptions<T> {
  /** Maximum items per batch. Defaults to 100 (Cloudflare Queues sendBatch limit). */
  readonly maxMessages?: number;
  /** Maximum aggregate UTF-8 bytes per batch. Defaults to 200_000. */
  readonly maxBytes?: number;
  /** Encodes an item to text for UTF-8 byte accounting. Defaults to JSON.stringify. */
  readonly encode?: (item: T) => string;
}

/**
 * Splits items into ordered batches bounded by both item count (maxMessages) and aggregate UTF-8
 * byte length (maxBytes). Non-finite or non-positive limits fall back to defaults (100 messages,
 * 200_000 bytes). Throws RangeError if any single encoded item exceeds maxBytes so no returned
 * batch ever exceeds the byte limit.
 */
export function batchQueueMessages<T>(items: readonly T[], options?: BatchQueueMessagesOptions<T>): T[][] {
  if (items.length === 0) return [];
  const rawMaxMessages = options?.maxMessages;
  const maxMessages =
    typeof rawMaxMessages === "number" && Number.isFinite(rawMaxMessages) && rawMaxMessages >= 1
      ? Math.floor(rawMaxMessages)
      : 100;
  const rawMaxBytes = options?.maxBytes;
  const maxBytes =
    typeof rawMaxBytes === "number" && Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1
      ? Math.floor(rawMaxBytes)
      : DEFAULT_QUEUE_BATCH_MAX_BYTES;
  const encode = options?.encode ?? ((item: T): string => JSON.stringify(item) ?? "");

  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;

  for (const item of items) {
    const itemBytes = utf8Encode(encode(item)).byteLength;
    if (itemBytes > maxBytes) {
      throw new RangeError(
        `o11y: queue message size ${itemBytes} bytes exceeds batch limit of ${maxBytes} bytes`,
      );
    }
    if (current.length > 0 && (current.length >= maxMessages || currentBytes + itemBytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
