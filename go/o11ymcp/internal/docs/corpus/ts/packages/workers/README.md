# @libo11y/workers

The libo11y platform for Cloudflare Workers and Durable Objects (workerd).
It binds [`@libo11y/core`](https://github.com/libo11y/libo11y/tree/main/ts/packages/core)
to a Worker isolate: setup memoized per isolate, OTLP/HTTP export over
`fetch` or a binding's `fetch`, the `AsyncLocalStorage` context, cumulative
metrics exported on flush, flushing through `waitUntil`, and spans for
`fetch`, `queue` and `scheduled` handlers.

```sh
npm install @libo11y/workers
```

The package first ships in `ts/v0.8.0`. Until its first npm publish,
install it from the [`ts/v0.8.0` GitHub Release](https://github.com/libo11y/libo11y/releases/tag/ts/v0.8.0)
together with the matching `0.8.0` dependency tarballs (and pin them in
`package.json` `overrides`, because `0.8.0` is not on npm):

```sh
npm install \
  https://github.com/libo11y/libo11y/releases/download/ts/v0.8.0/libo11y-spec-0.8.0.tgz \
  https://github.com/libo11y/libo11y/releases/download/ts/v0.8.0/libo11y-core-0.8.0.tgz \
  https://github.com/libo11y/libo11y/releases/download/ts/v0.8.0/libo11y-server-0.8.0.tgz \
  https://github.com/libo11y/libo11y/releases/download/ts/v0.8.0/libo11y-workers-0.8.0.tgz
```

`@opentelemetry/api` is a peer dependency. npm 7 and later and Bun install
it automatically. If your application already depends on it, use a version
that satisfies `>=1.10.0 <1.11.0`.

The package imports one Node builtin, `node:async_hooks`, for the context.
workerd provides it under the `nodejs_compat` compatibility flag, which is
on by default from compatibility date 2026-08-04, or under `nodejs_als`
alone. With an earlier date, add one of them to the Wrangler configuration:

```jsonc
// wrangler.jsonc
{
  "compatibility_date": "2026-07-01",
  "compatibility_flags": ["nodejs_compat"]
}
```

For an Effect application, add [`@libo11y/effect`](https://github.com/libo11y/libo11y/tree/main/ts/packages/effect).

## Quick start

`instrument` wraps the handler object a Worker exports. Each invocation sets
telemetry up (once per isolate), runs inside a span, and flushes through
`ctx.waitUntil` after the response:

```ts
import { instrument, setRoute } from "@libo11y/workers";

interface Env {
  readonly ENVIRONMENT: string;
  readonly OTLP: Fetcher;
}

export default instrument(
  {
    async fetch(request: Request, env: Env): Promise<Response> {
      setRoute("/items/:id");
      return new Response("ok");
    },
  },
  {
    options: (env) => ({
      serviceName: "api",
      environment: env.ENVIRONMENT,
      env,
      exporter: {
        endpoint: "http://alloy.o11y.svc.cluster.local:4318",
        fetch: (req) => env.OTLP.fetch(req),
      },
    }),
  },
);
```

`fetch` runs through `instrumentServe`, with `serve` as its options: a
`SERVER` span named `"<METHOD> <route>"`, where the handler names the route
with `setRoute` or `serve.route` does, that continues an inbound W3C `traceparent`, the stable
HTTP semantic conventions, and `http.server.request.duration` with
exemplars. `queue` gets a `CONSUMER` span `"process <queue>"` with the
messaging attributes, and `scheduled` a `SERVER` span `"scheduled <cron>"`
with `faas.trigger`, `faas.cron` and `faas.time`. A throw marks the span
failed and is rethrown. Other members of the handler, such as `email`, pass
through. `instrument` returns a new plain object, so pass an object literal
rather than a class instance.

When setup fails, for example without a service name, the handler runs
without telemetry and the failure is written once per isolate to
`console.warn`.

## Setup and flushing by hand

An application that makes its own server spans, as Effect's `HttpServer`
does, or a Durable Object, calls `setup` and `scheduleFlush` itself:

```ts
import { scheduleFlush, setup, type WorkersOptions } from "@libo11y/workers";

const options = (env: Env): WorkersOptions => ({ serviceName: "api", environment: env.ENVIRONMENT, env });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const telemetry = await setup(options(env));
    try {
      return await handle(request);
    } finally {
      scheduleFlush(ctx, telemetry);
    }
  },
} satisfies ExportedHandler<Env>;
```

- `setup(options)` builds the telemetry on the first call in an isolate and
  installs it globally, as `@libo11y/server`'s `setup` does. Every later
  call, and every call made while the first is still building, gets the same
  telemetry, whatever options it passes. Call it inside a handler: workerd
  lets no timer or I/O start in a module's global scope. It rejects with
  `O11yError` for a missing service name or environment, and the next call
  tries again. After the telemetry shuts down, the next call builds a new
  one.
- `scheduleFlush(ctx, telemetry, options?)` hands `telemetry.forceFlush()` to
  `ctx.waitUntil`, so the export outlives the response. `ctx` is a Worker's
  `ExecutionContext` or a Durable Object's `DurableObjectState`; both have
  `waitUntil`. `telemetry` may be `setup`'s promise. It returns the flush,
  which never rejects.
- `createTelemetry(options)` builds a telemetry without installing it and
  without memoizing it.

`instrumentServe`, `instrumentFetch` and `setRoute` are re-exported from
`@libo11y/server/edge`, the part of `@libo11y/server` that imports no
Node builtin.

## Durable Objects

A Durable Object shares its isolate, and so its telemetry, with the Worker
that defines it. Set up in the handler and flush through the object's own
`waitUntil`:

```ts
import { DurableObject } from "cloudflare:workers";
import { instrumentServe, scheduleFlush, setup } from "@libo11y/workers";

export class Room extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const telemetry = await setup(options(this.env));
    const serve = instrumentServe(() => this.handle(request), { telemetry, route: () => "/room" });
    try {
      return await serve(request);
    } finally {
      scheduleFlush(this.ctx, telemetry);
    }
  }
}
```

A Worker that calls the object through `instrumentFetch` propagates its
trace context, so the object's server span is a child of the Worker's
client span:

```ts
const stub = env.ROOM.get(env.ROOM.idFromName("lobby"));
const call = instrumentFetch((input, init) => stub.fetch(new Request(input, init)), { telemetry });
const res = await call("https://room.internal/");
```

## Configuration

A Worker has no process environment. Configuration comes from the options,
then from the Worker's env bindings: pass the `env` object as `env`, and
its string-valued `OTEL_*` keys are read as the standard variables, such as
`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_*`,
`OTEL_TRACES_SAMPLER` and `OTEL_SDK_DISABLED`. Every other binding is
ignored. Nothing reads `process.env`. With `hermetic: true` no variable is
read, and a signal with nothing injected exports nothing, as in core.

`WorkersOptions` is core's `TelemetryOptions` with three more fields:

| Option                       | Default                     | What it does                                                                         |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------ |
| `env`                        | none                        | the Worker's env bindings, for their `OTEL_*` variables                              |
| `exporter`                   | from `OTEL_EXPORTER_OTLP_*` | where and how to export, as below                                                    |
| `metricsFlushIntervalMillis` | `15000`                     | the least time between two metric exports of one isolate; `0` exports on every flush |

`exporter` takes:

| Field                                               | Default                 | Variable it beats                                                                   |
| --------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `endpoint`                                          | `http://localhost:4318` | `OTEL_EXPORTER_OTLP_ENDPOINT`; `v1/traces`, `v1/metrics` and `v1/logs` are appended |
| `tracesEndpoint`, `metricsEndpoint`, `logsEndpoint` | from `endpoint`         | `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT`, used as given                               |
| `headers`                                           | none                    | merged over `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS`  |
| `fetch`                                             | the global `fetch`      | none; pass a service binding's or a Workers VPC binding's                           |
| `compression`                                       | `"none"`                | `OTEL_EXPORTER_OTLP_COMPRESSION`; `"gzip"` uses `CompressionStream`                 |
| `timeoutMillis`                                     | `10000`                 | `OTEL_EXPORTER_OTLP_TIMEOUT` and `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT`              |

`OTEL_EXPORTER_OTLP_PROTOCOL` chooses `http/protobuf` (the default) or
`http/json`. To export through a binding, write the function so the binding
stays its `this`: `fetch: (req) => env.OTLP.fetch(req)`.

An export never throws into the application. A status outside 2xx, a
network error or a deadline fails the export, and the flush report names
the failed signals. There are no retries: an invocation is too short to wait
for one.

## Metrics

Metrics are CUMULATIVE, which Prometheus' OTLP receiver requires, unless
`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` says `delta` or
`lowmemory`. A periodic reader cannot work in a Worker, since a timer runs
only while an invocation is alive, so the metric reader has no timer: it
exports when the telemetry flushes, at most once per
`metricsFlushIntervalMillis`, and always at shutdown. A skipped flush loses
nothing, because the next export carries every measurement since the
isolate started. Traces and logs export on every flush.

## Resource

Besides the service identity, the resource holds `telemetry.sdk.*` with
`telemetry.sdk.language` `webjs`, `cloud.provider` `cloudflare`, and, when
the runtime reports itself as Cloudflare Workers, `process.runtime.name`
`workerd`. `service.instance.id` is a random UUID per isolate. Pass the
version from a version metadata binding as `serviceVersion`, such as
`env.CF_VERSION_METADATA.id`.

## Testing

`instrument` takes `telemetry` in place of `options`, so a test passes a
[`@libo11y/test`](https://github.com/libo11y/libo11y/tree/main/ts/packages/test) recorder's telemetry and asserts what the handler
emitted:

```ts
import { createRecorder } from "@libo11y/test";

const rec = await createRecorder();
const worker = instrument(handler, { telemetry: () => rec.telemetry });
await worker.fetch(new Request("https://api.test/items/7"), env, { waitUntil: () => {} });
rec.assertCorrelated();
await rec.shutdown();
```

The package's own suite runs a Worker, a Durable Object and an Effect
`HttpRouter` app under a real workerd (`src/workerd.test.ts`) and checks what
reaches an OTLP sink.

## Known limitations

- `Date.now()` and `performance.now()` advance only across I/O in workerd, so
  a span that does only CPU work has a duration of 0.
- Each isolate is a separate `service.instance.id` with its own cumulative
  series. Prometheus sees a new series per isolate, and the measurements of
  an isolate that is evicted after its last metric export are lost.
- A span that ends after its invocation's flush, such as the server span of
  a streamed HTML or event-stream body, is exported by a later flush in the
  same isolate.
- Every isolate emits the `o11y.telemetry.configured` canary once. Set
  `startupSummary: false` to leave it out.
- The `nodejs_compat` or `nodejs_als` flag is required.
