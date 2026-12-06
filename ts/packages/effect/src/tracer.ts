/**
 * The Effect Tracer over a libo11y telemetry: @effect/opentelemetry's OtelTracer, given the
 * telemetry's tracer provider. Effect spans, including those of Effect's HttpServer, HttpClient,
 * RPC and SQL modules, become OpenTelemetry spans of that provider, so they pass libo11y's
 * redaction and sampling and land in the same traces as the spans of plain OpenTelemetry code.
 * While a traced effect runs the tracer keeps its span active in the OpenTelemetry context, so
 * libo11y's logger and instrumentFetch see it.
 */
import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import type { Telemetry } from "@libo11y/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import { activePropagatedSpan } from "./span-context.ts";

/** SQL tracing options for tracerLayer and layer. */
export interface SqlLayerOptions {
  /**
   * Re-parent detached `sql.connect` root spans (emitted by `@effect/sql-pg` `PgPool`) onto the
   * current fiber's active propagated Effect span and set `Statement.SpanPropagationEnabled = true`.
   * Default false.
   */
  readonly parentConnectSpans?: boolean;
}

/** Options for tracerLayer. */
export interface TracerLayerOptions {
  /** Optional SQL span parenting behavior. */
  readonly sql?: SqlLayerOptions;
}

/**
 * Wraps an Effect Tracer so detached `sql.connect` root spans (`options.root && Option.isNone(options.parent)`)
 * attach to the active propagated Effect span (skipping Tracer.DisablePropagation frames).
 */
export function wrapSqlConnectTracer(base: Tracer.Tracer): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      if (options.name === "sql.connect" && options.root && Option.isNone(options.parent)) {
        const parent = activePropagatedSpan();
        if (parent !== undefined) {
          return base.span({
            ...options,
            root: false,
            parent: Option.some(parent),
            sampled: parent.sampled ? options.sampled : false,
          });
        }
      }
      return base.span(options);
    },
    ...(base.context === undefined ? {} : { context: base.context }),
  });
}

/**
 * A layer that installs the Effect Tracer over telemetry.tracerProvider, with the instrumentation
 * scope "effect". It also provides the OtelTracer service of `@effect/opentelemetry`.
 */
export function tracerLayer(
  telemetry: Telemetry,
  options: TracerLayerOptions = {},
): Layer.Layer<OtelTracer.OtelTracer> {
  if (options.sql?.parentConnectSpans !== true) {
    return OtelTracer.layer.pipe(
      Layer.provide(Layer.succeed(OtelTracer.OtelTracerProvider, telemetry.tracerProvider)),
    );
  }
  const otelTracerLayer = OtelTracer.layerTracer.pipe(
    Layer.provide(Layer.succeed(OtelTracer.OtelTracerProvider, telemetry.tracerProvider)),
  );
  const effectTracerLayer = Layer.effect(Tracer.Tracer, Effect.map(OtelTracer.make, wrapSqlConnectTracer));
  const sqlPropagationLayer = Layer.succeed(Statement.SpanPropagationEnabled, true);
  return Layer.merge(effectTracerLayer, sqlPropagationLayer).pipe(Layer.provideMerge(otelTracerLayer));
}
