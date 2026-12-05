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
import * as Layer from "effect/Layer";

/**
 * A layer that installs the Effect Tracer over telemetry.tracerProvider, with the instrumentation
 * scope "effect". It also provides the OtelTracer service of `@effect/opentelemetry`.
 */
export function tracerLayer(telemetry: Telemetry): Layer.Layer<OtelTracer.OtelTracer> {
  return OtelTracer.layer.pipe(
    Layer.provide(Layer.succeed(OtelTracer.OtelTracerProvider, telemetry.tracerProvider)),
  );
}
