# @libo11y/effect

The libo11y bridge for [Effect](https://effect.website) 4. It reports an
Effect program to a libo11y telemetry from any platform package:
[`@libo11y/server`](https://github.com/libo11y/libo11y/tree/main/ts/packages/server) on Bun and Node,
[`@libo11y/workers`](https://github.com/libo11y/libo11y/tree/main/ts/packages/workers) on Cloudflare Workers, or
[`@libo11y/web`](https://github.com/libo11y/libo11y/tree/main/ts/packages/web) in browsers. Effect spans, logs and metrics are
then exported, correlated and redacted with everything else the telemetry
exports.

```sh
npm install @libo11y/effect effect @effect/opentelemetry
```

The package first ships in `ts/v0.8.0`. Until its first npm publish,
install it from the [`ts/v0.8.0` GitHub Release](https://github.com/libo11y/libo11y/releases/tag/ts/v0.8.0)
together with the matching `0.8.0` dependency tarballs (and pin them in
`package.json` `overrides`, because `0.8.0` is not on npm, alongside your
chosen `0.8.0` platform tarball):

```sh
npm install \
  https://github.com/libo11y/libo11y/releases/download/ts/v0.8.0/libo11y-spec-0.8.0.tgz \
  https://github.com/libo11y/libo11y/releases/download/ts/v0.8.0/libo11y-core-0.8.0.tgz \
  https://github.com/libo11y/libo11y/releases/download/ts/v0.8.0/libo11y-effect-0.8.0.tgz \
  effect @effect/opentelemetry
```

`effect` and `@effect/opentelemetry` (both `^4.2.0`) and
`@opentelemetry/api` (`>=1.10.0 <1.11.0`) are peer dependencies.
`@effect/opentelemetry` 4.2.0 is the first release built on OpenTelemetry
JS 3.x, which libo11y uses. Only its `OtelTracer` module is loaded.

libo11y wraps setup, not instrumentation, so the package is layers and two
small helpers, and no span or metric wrapper types. Write Effect as usual:
`Effect.withSpan`, `Effect.log`, `Effect.annotateLogs`, `Metric.counter`.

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

- `tracerLayer(telemetry)`: the Effect `Tracer` over
  `telemetry.tracerProvider`, from `@effect/opentelemetry`'s `OtelTracer`.
  Effect spans, including those of Effect's `HttpServer`, `HttpClient`, RPC
  and SQL modules, become OpenTelemetry spans of that provider, so they pass
  libo11y's sampler and redaction and land in the same traces as other
  spans. An inbound W3C `traceparent` that Effect's `HttpServer` reads
  becomes the parent of its server span, and an Effect span started inside
  an active OpenTelemetry span is its child. While a traced effect runs, its
  span is the active OpenTelemetry span, so `instrumentFetch` and other
  OpenTelemetry code see it. The instrumentation scope is `effect`.
- `loggerLayer(telemetry)`: an Effect `Logger` (`makeLogger(telemetry)`)
  that writes each record through `telemetry.logger`, to the console sink
  and the OTLP leg. Records carry the trace and span IDs of the fiber's
  Effect span. Log annotations become attributes, plain objects staying
  groups; log spans become `effect.log_span.<label>` in milliseconds; a
  failure or defect in the cause becomes `exception.type`,
  `exception.message` and `exception.stacktrace`. The sensitivity policy
  drops secret and PII attributes by key, as for every libo11y record.
  Effect's `MinimumLogLevel` filters first, then libo11y's `logLevel`.
- `metricsLayer(telemetry)`: Effect metrics on `telemetry.meterProvider`.
  Counters and frequencies add to OpenTelemetry counters (a counter that is
  not incremental becomes an up-down counter, and a frequency's word is the
  attribute `key`), histograms record with their own boundaries, summaries
  record into a histogram, and gauges are observed at each collection. A
  measurement inside a sampled Effect span carries an exemplar of it.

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
import { Effect, Layer } from "effect";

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

## Cloudflare Workers

Build the app once per isolate and flush after every request through
`waitUntil`. Effect's `HttpServer` makes the server span, so call `setup`
and `scheduleFlush` from `@libo11y/workers` rather than `instrument`:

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

A queue consumer or a Durable Object runs its effects with a runtime built
once per isolate:

```ts
import { type Libo11yServices, layer } from "@libo11y/effect";
import { ManagedRuntime } from "effect";

let runtime: ManagedRuntime.ManagedRuntime<Libo11yServices, never> | undefined;

export default {
  async queue(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> {
    const telemetry = await setup(options(env));
    runtime ??= ManagedRuntime.make(layer(telemetry));
    try {
      await runtime.runPromise(
        Effect.forEach(batch.messages, (m) => handle(m)).pipe(
          Effect.withSpan(`process ${batch.queue}`, { kind: "consumer" }),
        ),
      );
    } finally {
      scheduleFlush(ctx, telemetry);
    }
  },
} satisfies ExportedHandler<Env>;
```

In a Durable Object, flush through the object's own state:
`scheduleFlush(this.ctx, telemetry)`.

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

- The metrics bridge provides Effect's `MetricRegistry` with a registry that
  wraps each series' update hook as Effect registers it. A series registered
  with `Metric.registerUnsafe` reports through its read hook only, so only
  gauges registered that way are exported.
- Effect metrics have no unit, so the instruments have none.
- Without a global OpenTelemetry context manager, as with a telemetry from
  `createTelemetry` and no recorder, log records are not correlated. The
  `setup` of every platform package installs one.
