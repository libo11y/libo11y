/**
 * Internal helpers for resolving the active propagated Effect span and mapping it onto an
 * OpenTelemetry Context while skipping Tracer.DisablePropagation frames and invalid span contexts.
 */
import {
  isSpanContextValid,
  type Context as OtelContext,
  type SpanContext,
  TraceFlags,
  trace,
} from "@opentelemetry/api";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

/**
 * Walks past spans annotated with Tracer.DisablePropagation, matching OtelTracer's
 * getPropagatedSpan (and Effect's internal filterDisablePropagation).
 */
export function getPropagatedSpan(span: Tracer.AnySpan | undefined): Tracer.AnySpan | undefined {
  let current = span;
  while (current !== undefined && Context.get(current.annotations, Tracer.DisablePropagation)) {
    current = current._tag === "Span" ? Option.getOrUndefined(current.parent) : undefined;
  }
  return current;
}

/** Active propagated Effect span on the current fiber, if any. */
export function activePropagatedSpan(): Tracer.AnySpan | undefined {
  const fiber = Fiber.getCurrent();
  if (fiber === undefined) return undefined;
  return getPropagatedSpan(Context.getOrUndefined(fiber.context, Tracer.ParentSpan));
}

/**
 * Attaches an Effect span onto an OpenTelemetry Context when its span context is valid.
 * Preserves the underlying OpenTelemetry Span object when present (e.g. OtelSpan).
 */
export function contextOfSpan(span: Tracer.AnySpan, base: OtelContext): OtelContext {
  const otel = (span as { readonly span?: unknown }).span;
  if (
    typeof otel === "object" &&
    otel !== null &&
    typeof (otel as { spanContext?: unknown }).spanContext === "function"
  ) {
    const otelSpan = otel as Parameters<typeof trace.setSpan>[1];
    if (!isSpanContextValid(otelSpan.spanContext())) return base;
    return trace.setSpan(base, otelSpan);
  }
  const sc: SpanContext = {
    traceId: span.traceId,
    spanId: span.spanId,
    traceFlags: span.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: span._tag === "ExternalSpan",
  };
  if (!isSpanContextValid(sc)) return base;
  return trace.setSpanContext(base, sc);
}
