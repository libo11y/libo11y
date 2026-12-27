/**
 * The Effect Tracer over a libo11y telemetry: @effect/opentelemetry's OtelTracer, given the
 * telemetry's tracer provider. Effect spans, including those of Effect's HttpServer, HttpClient,
 * RPC and SQL modules, become OpenTelemetry spans of that provider, so they pass libo11y's
 * redaction and sampling and land in the same traces as the spans of plain OpenTelemetry code.
 * While a traced effect runs the tracer keeps its span active in the OpenTelemetry context, so
 * libo11y's logger and instrumentFetch see it. Where Effect cannot restore the OpenTelemetry context
 * a fiber started in, the tracer does (context-tracer.ts).
 */
import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import type { Telemetry } from "@libo11y/core";
import { getPropagationConfig } from "@libo11y/core/internal";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import { contextTracerLayer } from "./context-tracer.ts";
import { activePropagatedSpan } from "./span-context.ts";

/** Whether telemetry is that of a browser or React Native, where contexts do not follow async work. */
export function isClientTelemetry(telemetry: Telemetry): boolean {
  const runtime = getPropagationConfig(telemetry)?.runtime;
  return runtime === "browser" || runtime === "react-native";
}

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
  const client = isClientTelemetry(telemetry);
  const isClient = () => client;
  const otelTracerLayer = OtelTracer.layerTracer.pipe(
    Layer.provide(Layer.succeed(OtelTracer.OtelTracerProvider, telemetry.tracerProvider)),
  );
  if (options.sql?.parentConnectSpans !== true) {
    return contextTracerLayer(OtelTracer.make, isClient).pipe(Layer.provideMerge(otelTracerLayer));
  }
  const effectTracerLayer = contextTracerLayer(Effect.map(OtelTracer.make, wrapSqlConnectTracer), isClient);
  const sqlPropagationLayer = Layer.succeed(Statement.SpanPropagationEnabled, true);
  return Layer.merge(effectTracerLayer, sqlPropagationLayer).pipe(Layer.provideMerge(otelTracerLayer));
}
