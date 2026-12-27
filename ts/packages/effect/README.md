# @libo11y/effect

The libo11y bridge for [Effect](https://effect.website) 4. It reports an
Effect program to a libo11y telemetry from any platform package:
[`@libo11y/server`](https://github.com/libo11y/libo11y/tree/main/ts/packages/server) on Bun and Node,
[`@libo11y/workers`](https://github.com/libo11y/libo11y/tree/main/ts/packages/workers) on Cloudflare Workers,
[`@libo11y/web`](https://github.com/libo11y/libo11y/tree/main/ts/packages/web) / [`@libo11y/rum`](https://github.com/libo11y/libo11y/tree/main/ts/packages/rum) in browsers, or
[`@libo11y/react-native`](https://github.com/libo11y/libo11y/tree/main/ts/packages/react-native) in React Native.
Effect spans, logs and metrics are exported, correlated and redacted with
everything else the telemetry exports.

```sh
npm install @libo11y/effect effect @effect/opentelemetry
```

The package first ships in `ts/v0.8.0`, published on npm there and at `0.10.0`
(and attached as a tarball to the
[`ts/v0.10.0` GitHub Release](https://github.com/libo11y/libo11y/releases/tag/ts/v0.10.0)).

`effect` and `@effect/opentelemetry` (both `^4.2.0`) and
`@opentelemetry/api` (`>=1.10.0 <1.11.0`) are peer dependencies.
`@effect/opentelemetry` 4.2.0 is the first release built on OpenTelemetry
JS 3.x, which libo11y uses. Only its `OtelTracer` module is loaded.

Write Effect as usual: `Effect.withSpan`, `Effect.log`,
`Effect.annotateLogs`, `Metric.counter`.

## Quick start

```ts
import { layer } from "@libo11y/effect";
import { setup } from "@libo11y/server";
import { Effect } from "effect";

const telemetry = await setup({ serviceName: "checkout", environment: "production" });

const program = Effect.log("order placed").pipe(
  Effect.annotateLogs({ "order.id": "ord-42" }),
  Effect.withSpan("checkout.place"),
);

await Effect.runPromise(program.pipe(Effect.provide(layer(telemetry))));
await telemetry.shutdown();
```

## What the layer installs

`layer(telemetry, options?)` merges three layers, each also exported on
its own:

- `tracerLayer(telemetry, options?)`: the Effect `Tracer` over
  `telemetry.tracerProvider`, from `@effect/opentelemetry`'s `OtelTracer`.
  Effect spans, including those of Effect's `HttpServer`, `HttpClient`, RPC
  and SQL modules, become OpenTelemetry spans of that provider, so they pass
  libo11y's sampler and redaction and land in the same traces as other
  spans. An inbound W3C `traceparent` that Effect's `HttpServer` reads
  becomes the parent of its server span, and an Effect span started inside
  an active OpenTelemetry span is its child. While a traced effect runs, its
  span is the active OpenTelemetry span, so `instrumentFetch` and other
  OpenTelemetry code see it. The instrumentation scope is `effect`.
  Pass `sql: { parentConnectSpans: true }` (on `layer` or `tracerLayer`) to
  re-parent `@effect/sql-pg`'s detached `sql.connect` root spans onto the
  active propagated Effect span and enable `Statement.SpanPropagationEnabled`.
- `loggerLayer(telemetry)`: an Effect `Logger` (`makeLogger(telemetry)`)
  that writes each record through `telemetry.logger`, to the console sink
  and the OTLP leg. Records carry the trace and span IDs of the fiber's
  propagated Effect span (walking past `Tracer.DisablePropagation` spans).
  Log annotations become attributes, plain objects staying groups; log spans
  become `effect.log_span.<label>` in milliseconds; a failure or defect in
  the cause becomes `exception.type`, `exception.message` and
  `exception.stacktrace`. The sensitivity policy drops secret and PII
  attributes by key, as for every libo11y record. Effect's
  `MinimumLogLevel` filters first, then libo11y's `logLevel`.
- `metricsLayer(telemetry)`: Effect metrics on `telemetry.meterProvider`.
  Counters and frequencies add to OpenTelemetry counters (a counter that is
  not incremental becomes an up-down counter, and a frequency's word is the
  attribute `key`), histograms record with their own boundaries, summaries
  record into a histogram, and gauges are observed at each collection.
  Pull-only `Counter`, `Frequency` and `Gauge` series registered through
  `Metric.registerUnsafe` are bridged via `ObservableCounter`,
  `ObservableUpDownCounter` and `ObservableGauge`. A measurement inside a
  sampled Effect span carries an exemplar of it.

By default the libo11y logger replaces Effect's loggers. It has a console
sink of its own, so Effect's default console logger would print every record
a second time. `options.logger` is `"replace"` (the default), `"merge"` to
keep the loggers already installed, or `"none"`. `options.metrics: false`
leaves metrics out.

`layer` also provides `Libo11yTelemetry`, the telemetry as a service, and
`@effect/opentelemetry`'s `OtelTracer` service.

## Owning the telemetry

`layerScoped(acquire, options?)` sets the telemetry up with `acquire` and
shuts it down when the layer's scope closes, with `options.shutdown` as the
deadline. A setup that rejects fails the layer with `Cause.UnknownError`
whose cause is the `O11yError`:

```ts
import { flush, layerScoped } from "@libo11y/effect";
import { setup } from "@libo11y/server";
import { Effect } from "effect";

const Observability = layerScoped(() => setup({ serviceName: "worker", environment: "production" }));

await Effect.runPromise(
  Effect.gen(function* () {
    yield* Effect.log("job done").pipe(Effect.withSpan("job"));
    yield* flush;
  }).pipe(Effect.provide(Observability)),
);
```

`flush` is an Effect that calls `forceFlush` on the `Libo11yTelemetry` in
context and succeeds with its `SignalReport`; `flushWith(options)` takes a
deadline. Neither fails.

## Client tracing and single-carrier RPC propagation

Browser and React Native clients often load telemetry lazily after first
paint and gate trace propagation on consent, kill switches and allowed
origins. `@libo11y/effect` provides late-bound client layers that enforce
one gated carrier per hop:

- `createTelemetryRef(initial?)`: mutable reference to a `Telemetry` handle.
  While unset, spans, logs, metrics and outbound trace propagation stay dark;
  calling `ref.set(telemetry)` activates them seamlessly.
- `clientLayer(telemetryOrRef, options?)`: installs Effect's Tracer (via
  `OtelTracer.layerWithoutOtelTracer`, creating no duplicate SDK), Logger
  and Metrics over a concrete `Telemetry` or live `TelemetryRef`.
- `httpClientLayer(telemetryOrRef, options?)`: wraps `FetchHttpClient.layer`
  with `HttpClient.TracerPropagationEnabled = false` (suppressing Effect's
  `b3` and ungated `traceparent` while keeping Effect's `CLIENT` HTTP span),
  uses the platform's untraced `fetch` (`pristineFetch` on web, depth-guarded
  `untracedFetch` on bare React Native so XHR instrumentation emits no
  duplicate span), strips all configured `propagator.fields()` (plus
  `options.propagatorFields` / W3C defaults) before injection and on blocked
  requests, and applies runtime-explicit redirect handling:
  - Server (`"server"`, Node, Bun, Workers): hop-by-hop validation using
    `redirect: "manual"`, stripping propagation headers (and cross-origin
    `authorization`/`cookie`) on unapproved or ignored hops.
  - Browser (`"browser"`): keeps `redirect: "follow"` by default on generic
    `httpClientLayer` (overridable to `"error"`), and defaults to
    `redirect: "error"` on `rpcProtocolHttpLayer` (overridable to
    `"follow"`).
  - React Native (`"react-native"`): runs over `untracedFetch` (`whatwg-fetch`
    over XHR ignores `redirect` mode in JS; list only trusted non-redirecting
    API origins in `propagateTo`).
- `stripHttpRpcSerialization(serializationLayer)` and
  `rpcProtocolHttpLayer(telemetryOrRef, options)`: strip `{ traceId, spanId, sampled }`
  from HTTP RPC `Request` bodies at the `RpcSerialization` encode boundary
  so HTTP headers are the sole carrier while preserving direct parent
  ancestry on unbatched HTTP RPC and `RpcClient.batch` span links on batched
  HTTP RPC.
- `webSocketConstructorLayer(telemetryOrRef, options?)`,
  `gateWebSocketConstructor(ctor, telemetryOrRef, options?)` and
  `gateSocketRpcProtocol(protocolLayer, telemetryOrRef, options)`: evaluate
  recording and destination gates synchronously right before wire `ws.send()`
  (after Effect's `Socket.fromWebSocket` `latch.whenOpen` resumes) so frames
  queued while opening or reconnecting have `{ traceId, spanId, sampled }`
  scrubbed if consent is revoked or the `ws:`/`wss:` origin is disallowed.
  Use `gateSocketRpcProtocol` for custom transports or binary serializations.

```ts
import {
  clientLayer,
  createTelemetryRef,
  rpcProtocolHttpLayer,
  webSocketConstructorLayer,
} from "@libo11y/effect";
import { Layer } from "effect";

export const telemetryRef = createTelemetryRef();
export const ClientTelemetry = clientLayer(telemetryRef);
export const ApiRpcProtocol = rpcProtocolHttpLayer(telemetryRef, {
  url: "https://api.example.com/rpc",
});
export const ChannelWebSocket = webSocketConstructorLayer(telemetryRef);
```

## Cloudflare Workers and detached context

Build the app once per isolate and flush after every request through
`waitUntil`. Effect's `HttpServer` makes the server span, so call `setup`
and `scheduleFlush` from `@libo11y/workers` (or `instrument(handler, { serve: false })`):

```ts
import { layer } from "@libo11y/effect";
import { scheduleFlush, setup, type WorkersOptions } from "@libo11y/workers";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

interface Env {
  readonly ENVIRONMENT: string;
  readonly OTLP: Fetcher; // a service binding or a Workers VPC binding to the collector
}

const Routes = HttpRouter.add(
  "GET",
  "/items/:id",
  Effect.gen(function* () {
    yield* Effect.log("looking up");
    return HttpServerResponse.text("found");
  }),
);

const options = (env: Env): WorkersOptions => ({
  serviceName: "api",
  environment: env.ENVIRONMENT,
  env,
  exporter: {
    endpoint: "http://alloy.o11y.svc.cluster.local:4318",
    fetch: (req) => env.OTLP.fetch(req),
  },
});

let app: { readonly handler: (request: Request) => Promise<Response> } | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const telemetry = await setup(options(env));
    app ??= HttpRouter.toWebHandler(Layer.mergeAll(Routes, layer(telemetry)));
    try {
      return await app.handler(request);
    } finally {
      scheduleFlush(ctx, telemetry);
    }
  },
} satisfies ExportedHandler<Env>;
```

For Durable Objects, alarms, cron triggers, queues and outbox handoffs,
`@libo11y/effect` provides thin Effect combinators over `@libo11y/core`'s
detached `Carrier` and `@libo11y/core/edge`'s semconv 1.41.0 span builders:

- `captureContext`: captures the active fiber's propagated span context and
  egress-filtered baggage into a detached `Carrier`.
- `withBaggage(entries)` (pipeable, or `withBaggage(effect, entries)`) and
  `getBaggageValue(key)`: the Effect-native forms of the core helpers
  (experimental). They run an Effect with `entries` set in the baggage of its
  OpenTelemetry context across async boundaries and forked child fibers, so
  every Effect span, log record, and metric data point recorded inside
  carries each key listed in `baggageAttributes`, and outgoing HTTP calls
  (`httpClientLayer`) and detached `Carrier`s (`captureContext`) propagate
  it. An `undefined` or `""` value removes that key within the scope.
  `entries` is read once, when the scope starts. The innermost scope wins,
  also with a `Tracer` of your own between two scopes, as long as it forwards
  both `span` and `context` to the tracer it wraps. In a Worker with
  `nodejs_als` and without `nodejs_compat`, install `layer` or `clientLayer`
  so that baggage stays in its scope across async boundaries. Effect cannot
  restore a fiber's context there, and these layers do it instead. Build the
  layer once, before the first request, and not in each request: they can only
  do it for fibers that start after the layer is built.
  A `Tracer` that replaces the layer's instead of wrapping it turns this off.
  `withTenant(key, tenant)` (or `withTenant(effect, key, tenant)`) and
  `currentTenant(key)` are thin one-key helpers over them. Keep listed values
  bounded, since each is a metric attribute.
- `withLinkedContext(carrier, name, options?)` and `linkCarriers(carriers)`:
  start a linked root span with merged carrier baggage, or attach deduplicated
  carrier links onto the active span. When multiple `Carrier`s disagree on a
  key listed in `baggageAttributes`, `withLinkedContext` drops that entry
  rather than letting the last carrier win; batch consumers whose messages
  carry different values should wrap per-message work with `withBaggage`.
- `traceDurableObjectMethods(className, methods, options?)`,
  `traceDurableObjectCall(className, method)`,
  `traceDurableObjectStub(className, stub, options?)` (preserving dual
  Effect/Stream return values) and `enrichDurableObjectRpc(className, handlers)`:
  emit or enrich semconv 1.41.0 Durable Object spans (`<Class>/<method>`,
  `rpc.system.name: "cloudflare_durable_object"`, `o11y.durable_object.class`).
  Arguments pass through unchanged by default. To propagate trace context
  (parenting the DO `SERVER` span directly to the stub `CLIENT` span) and
  baggage over DO RPC, deploy callees first with `{ acceptRpcCarrier: true }`,
  then enable `{ propagateRpcContext: true }` on callers. The caller's
  configured propagator injects `traceparent`, `tracestate` and `baggage`
  into a plain object appended as one trailing argument, captured inside the
  `CLIENT` span; the callee removes it and extracts it. No signature is used,
  because JS RPC is reachable only through bindings inside the account.
  Non-RPC members (`fetch`, `connect`, `alarm` and the others listed in the
  `@libo11y/workers` README) never receive it. When `propagateRpcContext: true` is enabled, the Effect stub returns an
  Effect (and dual Stream) for every RPC call, awaiting Effect, Stream, or
  Promise/thenable results; callers invoking raw Promise-based stubs directly
  with `await stub.method()` should use `@libo11y/workers`'s
  `traceDurableObjectStub`.
- `withAlarmSpan(className, callback, links?)`: root `SERVER` alarm span
  with `faas.trigger: "timer"` and optional carrier links.
- `withCronSpan(cron, jobOrOptions?)`: root `SERVER` scheduled span with
  `faas.trigger: "timer"`, `faas.cron` and optional ISO `faas.time`.
- `withQueueBatchSpan(queue, options?)`: wraps a streaming queue consumer in
  a root `CONSUMER` span (`process <queue>`), extracting deduplicated `_o11y`
  carriers as span links, recording `messaging.batch.message_count`, and
  invoking `options.onBatchCount(count)`.

## Testing

Pass a [`@libo11y/test`](https://github.com/libo11y/libo11y/tree/main/ts/packages/test) recorder's telemetry to `layer` and
assert on what the program emitted:

```ts
import { createRecorder } from "@libo11y/test";

const rec = await createRecorder();
await Effect.runPromise(program.pipe(Effect.provide(layer(rec.telemetry))));
rec.assertCorrelated();
await rec.assertTriangle({ metric: "orders" });
await rec.shutdown();
```

## Known limitations

- Pull-only `Histogram` and `Summary` series registered via
  `Metric.registerUnsafe` are not bridged because OpenTelemetry JS has no
  observable histogram or summary instrument (`Counter`, `Frequency` and
  `Gauge` registrations are bridged via `Observable*` instruments).
- Push `Metric.gauge` series bridge to synchronous OpenTelemetry `Gauge`
  instruments so updates carry active context attributes (`baggageAttributes`)
  and exemplars; under `delta` temporality, a synchronous gauge that is not
  updated during an export interval is not exported for that interval.
- Effect metrics have no unit, so the instruments have none.
- Without a global OpenTelemetry context manager, as with a telemetry from
  `createTelemetry` and no recorder, log records are not correlated. The
  `setup` of every platform package installs one.
