/**
 * The Effect Logger over a libo11y telemetry. Each Effect log record goes through telemetry.logger,
 * the libo11y logger, so it reaches both of its sinks (the console sink and the OTLP leg) through
 * one pipeline: the level gate, the attribute replacer and the sensitivity policy, which drops
 * secret and PII attributes by key. The record is written in the OpenTelemetry context of the
 * fiber's current Effect span, so it carries that span's trace and span IDs.
 *
 * - The message is the log's text: a string message as it is, any other part rendered with
 *   Effect's Inspectable, parts joined by a space.
 * - The level maps one to one (Trace, Debug, Info, Warn, Error, Fatal); All is trace and None is
 *   not logged. libo11y's own logLevel still applies after Effect's MinimumLogLevel.
 * - Log annotations become attributes under their own keys. Plain objects stay groups, so the
 *   policy judges each member on its dotted key.
 * - Log spans become effect.log_span.<label> attributes holding their duration in milliseconds, as
 *   @effect/opentelemetry's logger records them.
 * - A failure or defect in the cause becomes exception.type, exception.message and
 *   exception.stacktrace, from the first of Cause.prettyErrors.
 */
import type { Logger as Libo11yLogger, LogValue, Telemetry } from "@libo11y/core";
import { context, type Context as OtelContext, ROOT_CONTEXT, TraceFlags, trace } from "@opentelemetry/api";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Inspectable from "effect/Inspectable";
import type * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";

type Level = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

const LEVELS: Readonly<Record<LogLevel.LogLevel, Level | undefined>> = {
  All: "trace",
  Trace: "trace",
  Debug: "debug",
  Info: "info",
  Warn: "warn",
  Error: "error",
  Fatal: "fatal",
  None: undefined,
};

const MAX_DEPTH = 8;

function isPlainObject(v: object): boolean {
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Converts an annotation value to a value the libo11y logger takes. */
function toLogValue(value: unknown, depth = 0): LogValue {
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "undefined":
      return value;
    case "symbol":
    case "function":
      return Inspectable.toStringUnknown(value);
  }
  if (value === null) return null;
  if (value instanceof Uint8Array || value instanceof Error) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  if (depth >= MAX_DEPTH) return Inspectable.toStringUnknown(value);
  if (Array.isArray(value)) return value.map((v) => toLogValue(v, depth + 1));
  if (isPlainObject(value as object)) {
    const out: Record<string, LogValue> = {};
    for (const [k, v] of Object.entries(value as object)) out[k] = toLogValue(v, depth + 1);
    return out;
  }
  return Inspectable.toStringUnknown(value);
}

function messageText(message: unknown): string {
  const parts = Array.isArray(message) ? message : [message];
  return parts.map((p) => (typeof p === "string" ? p : Inspectable.toStringUnknown(p))).join(" ");
}

/** The OpenTelemetry context of an Effect span: its own span when it is an OpenTelemetry one. */
function contextOf(span: Tracer.AnySpan, base: OtelContext): OtelContext {
  const otel = (span as { readonly span?: unknown }).span;
  if (
    typeof otel === "object" &&
    otel !== null &&
    typeof (otel as { spanContext?: unknown }).spanContext === "function"
  ) {
    return trace.setSpan(base, otel as Parameters<typeof trace.setSpan>[1]);
  }
  return trace.setSpanContext(base, {
    traceId: span.traceId,
    spanId: span.spanId,
    traceFlags: span.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: span._tag === "ExternalSpan",
  });
}

function write(logger: Libo11yLogger, level: Level, msg: string, attrs: Record<string, LogValue>): void {
  switch (level) {
    case "trace":
      logger.trace(msg, attrs);
      return;
    case "debug":
      logger.debug(msg, attrs);
      return;
    case "info":
      logger.info(msg, attrs);
      return;
    case "warn":
      logger.warn(msg, attrs);
      return;
    case "error":
      logger.error(msg, attrs);
      return;
    case "fatal":
      logger.fatal(msg, attrs);
      return;
  }
}

/** An Effect Logger that writes every record through telemetry.logger. It never throws. */
export function makeLogger(telemetry: Telemetry): Logger.Logger<unknown, void> {
  return Logger.make((options) => {
    const level = LEVELS[options.logLevel];
    if (level === undefined) return;
    try {
      const attrs: Record<string, LogValue> = {};
      const errors = Cause.prettyErrors(options.cause);
      // First, so it is the Error the libo11y logger expands into exception.*.
      if (errors[0] !== undefined) attrs.exception = errors[0];
      for (const [key, value] of Object.entries(options.fiber.getRef(References.CurrentLogAnnotations))) {
        attrs[key] = toLogValue(value);
      }
      const now = options.date.getTime();
      for (const [label, start] of options.fiber.getRef(References.CurrentLogSpans)) {
        attrs[`effect.log_span.${label}`] = now - start;
      }
      const msg = messageText(options.message);
      const span = Context.getOrUndefined(options.fiber.context, Tracer.ParentSpan);
      const active = context.active();
      const ctx = span === undefined ? active : contextOf(span, active === undefined ? ROOT_CONTEXT : active);
      context.with(ctx, () => write(telemetry.logger, level, msg, attrs));
    } catch {
      // A telemetry library never fails its host: the libo11y logger reports its own failures.
    }
  });
}

/** Options for loggerLayer. */
export interface LoggerLayerOptions {
  /**
   * Keep the loggers already installed beside the libo11y logger. Default false, which replaces
   * them: the libo11y logger has a console sink of its own, so Effect's default console logger
   * would print every record twice.
   */
  readonly mergeWithExisting?: boolean;
}

/** A layer that installs makeLogger(telemetry) as Effect's logger. */
export function loggerLayer(telemetry: Telemetry, options: LoggerLayerOptions = {}): Layer.Layer<never> {
  return Logger.layer([makeLogger(telemetry)], { mergeWithExisting: options.mergeWithExisting ?? false });
}
