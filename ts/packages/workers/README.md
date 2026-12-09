# @libo11y/workers

The libo11y platform for Cloudflare Workers and Durable Objects (workerd).
It binds [`@libo11y/core`](https://github.com/libo11y/libo11y/tree/main/ts/packages/core)
to a Worker isolate: setup memoized per isolate, OTLP/HTTP export with bounded
retry over `fetch` or a binding's `fetch`, the `AsyncLocalStorage` context,
dirty-aware snapshot-diffing metrics exported on flush, flushing through
`waitUntil`, composable tracing helpers for Durable Objects, alarms, queues,
and cron triggers, and an authenticated RUM gateway proxy helper.

```sh
npm install @libo11y/workers
```

The package first ships in `ts/v0.8.0`, published on npm there and at `0.10.0`
(and attached as a tarball to the
[`ts/v0.10.0` GitHub Release](https://github.com/libo11y/libo11y/releases/tag/ts/v0.10.0)).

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
exemplars. Pass `serve: false` when a framework (such as Effect's `HttpRouter`)
owns its own HTTP server spans while keeping isolate setup and `waitUntil`
flushing. `queue` gets a `CONSUMER` span `"process <queue>"` with the
messaging attributes and automatic deduplicated span links extracted from
`_o11y` carriers in message bodies, and `scheduled` gets a `SERVER` span
`"scheduled <cron>"` with `faas.trigger`, `faas.cron` and `faas.time`. Both
`queue` and `scheduled` pass `{ forceMetrics: true }` on flush so changed
metrics export within the event even on mixed `fetch` + `queue`/`scheduled`
Workers. A throw marks the span failed and is rethrown. Other members of the
handler, such as `email`, pass through. `instrument` returns a new plain
object, so pass an object literal rather than a class instance.

When setup fails, for example without a service name, the handler runs
without telemetry and the failure is written once per isolate to
`console.warn`.

## Setup and flushing by hand

An application that manages its own spans or a Durable Object calls `setup`
and `scheduleFlush` directly (or uses `instrument(handler, { serve: false })`):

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
  `waitUntil`. `options.forceMetrics` bypasses `metricsFlushIntervalMillis`
  for that flush, and `options.timeoutMillis` (default `5000` ms) bounds both
  the flush and OTLP exporter retries. `telemetry` may be `setup`'s promise.
  It returns the flush, which never rejects.
- `createTelemetry(options)` builds a telemetry without installing it and
  without memoizing it.

`instrumentServe`, `instrumentFetch`, `setRoute`, and the byte-aware queue
carrier codec (`DEFAULT_CARRIER_FIELD`, `attachQueueCarrier`,
`extractQueueCarrier`, `batchQueueMessages`) are re-exported from
`@libo11y/core/edge`, which imports no Node builtin.

## Durable Objects, alarms, queues, and cron helpers

Composable tracing helpers emit semconv 1.41.0 spans under scope
`"@libo11y/workers"` without requiring `ExportedHandler` wrapping:

- `enrichDurableObjectSpan(span, className)`: adds `o11y.durable_object.class`
  to an existing span without opening a duplicate span.
- `traceDurableObjectMethod(className, method, fn, options?)` and
  `traceDurableObjectMethods(className, methods, options?)`: wrap Durable
  Object server methods in `SERVER` spans (`"<Class>/<method>"` with
  `rpc.system.name = "cloudflare_durable_object"`, `rpc.method`, and
  `o11y.durable_object.class`).
- `traceDurableObjectCall(className, method, fn, options?)` and
  `traceDurableObjectStub(className, stub, options?)`: wrap caller-side
  Durable Object calls in `CLIENT` spans (and inject W3C trace headers on
  `stub.fetch(...)`).
- `traceAlarm(className, callbackName, fn, options?)`: starts a root `SERVER`
  timer span linked to any supplied detached `Carrier`s.
- `traceScheduled(cronOrController, fn, options?)`: starts a root `SERVER`
  timer span (`"scheduled <job|cron>"`).
- `traceQueueBatch(batchOrQueue, fn, options?)`: starts a root `CONSUMER`
  span (`"process <queue>"`) and automatically links extracted `_o11y`
  `Carrier`s from batch messages.

A Durable Object shares its isolate, and so its telemetry, with the Worker
that defines it. Set up in the handler and flush through the object's own
`waitUntil`:

```ts
import { DurableObject } from "cloudflare:workers";
import { instrumentServe, scheduleFlush, setup, traceDurableObjectMethod } from "@libo11y/workers";

export class Room extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const telemetry = await setup(options(this.env));
    const handle = traceDurableObjectMethod("Room", "handle", () => this.handle(request), { telemetry });
    const serve = instrumentServe(handle, { telemetry, route: () => "/room" });
    try {
      return await serve(request);
    } finally {
      scheduleFlush(this.ctx, telemetry);
    }
  }
}
```

## RUM gateway proxy

`createRumProxy` and `proxyRum` forward same-origin `/_o11y/...` RUM ingest,
replay, remote config, and source map/dSYM upload requests to
`o11yrum-gateway` (typically over a Workers VPC Service binding):

```ts
import { createRumProxy, isRumProxyPath } from "@libo11y/workers";

const rumProxy = createRumProxy({
  gatewayOrigin: "http://o11yrum-gateway.o11y-rum.svc.cluster.local:8081",
  fetch: env.RUM_GATEWAY ? (req) => env.RUM_GATEWAY.fetch(req) : undefined,
  trustedEdge: { secret: env.RUM_EDGE_SECRET },
});

if (isRumProxyPath(new URL(request.url).pathname)) {
  return rumProxy(request);
}
```

The proxy strips `cookie`, forwarding headers, all inbound `cf-*` headers
(including spoofed `cf-ipcountry`), any inbound hop-credential header, and
`authorization` (except on `POST` to `/_o11y/v1/sourcemaps` and
`/_o11y/v1/dsyms`). It rebuilds `x-forwarded-for` strictly from
`cf-connecting-ip`, and when `trustedEdge` is configured it populates
`cf-ipcountry` strictly from Cloudflare's `request.cf.country` and injects
the configured hop-credential header (default `x-o11y-edge-secret`).

## Configuration

A Worker has no process environment. Configuration comes from the options,
then from the Worker's env bindings: pass the `env` object as `env`, and
its string-valued `OTEL_*` keys are read as the standard variables, such as
`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_*`,
`OTEL_TRACES_SAMPLER` and `OTEL_SDK_DISABLED`. Every other binding is
ignored. Nothing reads `process.env`. With `hermetic: true` no variable is
read, and a signal with nothing injected exports nothing, as in core.

`WorkersOptions` is core's `TelemetryOptions` with four more fields:

| Option                       | Default                                      | What it does                                                                                              |
| ---------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `env`                        | none                                         | the Worker's env bindings, for their `OTEL_*` variables                                                   |
| `exporter`                   | from `OTEL_EXPORTER_OTLP_*`                  | where and how to export, as below                                                                         |
| `additionalExporters`        | none                                         | extra OTLP exporters, each with its own endpoint, `fetch`, and temporality (experimental)                 |
| `metricsFlushIntervalMillis` | `0` (`15000` in `instrument()` with `serve`) | minimum time between metric collections in one isolate; `0` collects on every flush and exports on change |

`exporter` (and each entry in `additionalExporters`) takes:

| Field                                               | Default                        | Variable it beats (primary exporter only)                                                      |
| --------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `name`                                              | `"primary"` / `"additional-N"` | none; bounded `o11y.exporter` label on `o11y.export.failures`                                  |
| `endpoint`                                          | `http://localhost:4318`        | `OTEL_EXPORTER_OTLP_ENDPOINT`; `v1/traces`, `v1/metrics` and `v1/logs` are appended            |
| `tracesEndpoint`, `metricsEndpoint`, `logsEndpoint` | from `endpoint`                | `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT`, used as given                                          |
| `headers`                                           | none                           | merged over `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS`             |
| `fetch`                                             | the global `fetch`             | none; pass a service binding's or a Workers VPC binding's                                      |
| `compression`                                       | `"none"`                       | `OTEL_EXPORTER_OTLP_COMPRESSION`; `"gzip"` uses `CompressionStream`                            |
| `timeoutMillis`                                     | `10000`                        | `OTEL_EXPORTER_OTLP_TIMEOUT` and `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT`                         |
| `protocol`                                          | signal's resolved protocol     | `OTEL_EXPORTER_OTLP_PROTOCOL` (`"http/protobuf"` or `"http/json"`)                             |
| `temporalityPreference`                             | `"cumulative"`                 | `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` (`"cumulative"`, `"delta"`, `"lowmemory"`) |

`OTEL_EXPORTER_OTLP_PROTOCOL` chooses `http/protobuf` (the default) or
`http/json`. To export through a binding, write the function so the binding
stays its `this`: `fetch: (req) => env.OTLP.fetch(req)`. Entries in
`additionalExporters` do not inherit the primary exporter's `OTEL_EXPORTER_OTLP_*`
environment variables so credentials and endpoints stay isolated.

An export never throws into the application. Transient responses (`429`,
`502`, `503`, `504`) and network errors retry up to 2 times (3 total
attempts, 200 ms to 1000 ms equal jitter, honoring strict RFC 9110
`Retry-After`) with the exact same serialized payload bytes, strictly capped
within `Math.min(timeoutMillis, remainingFlushDeadlineMillis)` and failing
fast whenever the next wait would exceed the remaining deadline. Final export
failures after retries are exhausted increment the `o11y.export.failures`
self-metric counter (`METRIC_EXPORT_FAILURES`, labels `o11y.signal`,
`o11y.exporter`, `error.type`), recorded on `ROOT_CONTEXT`, so it carries no
baggage attribute. On `2xx` responses, a bounded response body is inspected for OTLP
`partialSuccess` rejections without failing the export.

## Baggage attributes, edge stripping, RPC context, and multiple exporters

These features are experimental and TypeScript-only in `0.10.0`
(`docs/SPEC.md` describes them, `docs/PARITY.md` tracks other languages).

### Baggage attributes

`baggageAttributes` lists W3C Baggage keys, each an RFC 7230 token. When a
listed key is in the active context's baggage, its value is copied as an
attribute of the same name onto every span when it starts, every log record,
and every synchronous metric data point recorded in that context. Unlisted
keys are never copied. This is the OpenTelemetry contrib
`BaggageSpanProcessor` pattern with an allowlist, extended to log records and
metric data points, which contrib does not stamp.

Set baggage after authentication with `withBaggage(entries, fn)` (or the thin
helper `withTenant(key, tenant, fn)`), and read it with
`getBaggageValue(key)` (or `currentTenant(key)`). The configured propagator
carries it across `instrumentFetch`, `traceServiceBinding` and
`traceDurableObjectStub` `fetch` calls, opt-in JS RPC context (below), and
detached queue `Carrier`s.

```ts
import { instrument, withBaggage } from "@libo11y/workers";

export default instrument(
  {
    async fetch(request: Request, env: Env): Promise<Response> {
      const orgId = await authenticateOrg(request); // for example "org_123"
      return withBaggage({ "app.tenant": orgId }, () => handleRequest(request, env));
    },
  },
  {
    options: (env) => ({
      serviceName: "api",
      environment: env.ENVIRONMENT,
      baggageAttributes: ["app.tenant"],
      env,
    }),
  },
);
```

Every listed key is a metric attribute, and each distinct value starts new
time series on every instrument recorded in its context. List only keys with
bounded values. Never list a user ID, request ID, or free text.

### Public edge stripping and `trustBoundary`

Any client can send a `baggage` header, and the W3C Baggage specification's
security considerations treat a received header as untrusted input. So
`instrument()` defaults `trustBoundary` to `"public"` for `fetch` handlers
(including with `serve: false`), and `instrumentServe` defaults to
`"public"` too. At a public boundary the keys in `stripBaggageKeys` (default:
`baggageAttributes`) are removed from `Request.headers` and from the
extracted context before anything reads them. Unrelated baggage entries are
kept.

- **`trustBoundary: "internal"` is only safe when the Worker is unreachable
  from the public internet**: set `workers_dev = false` and
  `preview_urls = false`, and attach no public routes, so only Service
  Bindings and Durable Objects reach it.
- **Mixed Workers:** pass a classifier `(request, env, ctx) => "public" |
  "internal"`, called once per request. Classify with a signal callers
  cannot forge, such as a shared secret header checked against `env`, never
  `Host` or the path alone. A classifier that throws counts as `"public"`.
- **Outer HTTP metrics on public Workers:** `http.server.request.duration`
  and the outer `SERVER` span carry no listed key, because the application
  sets it inside the handler. Internal hops and everything recorded inside
  `withBaggage` carry it.
- For a manual HTTP handler, call `stripBaggageFromRequest(request, keys)`
  and `stripBaggageFromContext(ctx, keys)`.

### JS RPC context

Durable Object RPC and `WorkerEntrypoint` RPC have no headers. The opt-in
flags carry the W3C context in a plain trailing argument instead:

1. **Deploy callees first** with `{ acceptRpcCarrier: true }` on
   `traceDurableObjectMethod(s)` or `traceRpcMethod(s)`.
2. **Enable callers second** with `{ propagateRpcContext: true }` on
   `traceDurableObjectStub` or `traceServiceBinding`.

The caller's configured TextMapPropagator injects `traceparent`,
`tracestate` and `baggage` into a plain object, appended as one argument
`{ __libo11y_rpc_context_v1: { traceparent, tracestate?, baggage? } }`. The
callee removes it and extracts it with its propagator, so the callee's
`SERVER` span is a child of the caller's `CLIENT` span. Both flags default to
`false`, which leaves RPC arguments byte-identical. Non-RPC methods
(`fetch`, `connect`, `queue`, `scheduled`, `tail`, `email`, `alarm`, `dup`,
`dispose`, and the WebSocket handlers) never receive the argument. No
signature is used: JS RPC is reachable only through bindings inside the
account, so the callee treats the carrier like headers on an internal
service-binding fetch.

### Metrics temporality

`temporalityPreference` and `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`
follow the OpenTelemetry specification:

| Preference             | Counter, Histogram | ObservableCounter | UpDownCounter, ObservableUpDownCounter |
| ---------------------- | ------------------ | ----------------- | -------------------------------------- |
| `cumulative` (default) | CUMULATIVE         | CUMULATIVE        | CUMULATIVE                             |
| `delta`                | DELTA              | DELTA             | CUMULATIVE                             |
| `lowmemory`            | DELTA              | CUMULATIVE        | CUMULATIVE                             |

`service.instance.id` stays on the resource of every signal whatever the
preference. OpenTelemetry assumes one writer per metric stream, and
`service.instance.id` is what keeps isolates apart: delta streams from many
isolates with that identity removed would collide unless something
downstream aggregates them. To collapse per-isolate series, do it in a
collector, for example drop `service.instance.id` with an `attributes` or
`transform` processor and aggregate the result, or use a consumer that
aggregates deltas across instances.

### Multiple exporters

`additionalExporters` adds exporters beside `exporter`, each with its own
endpoint, `fetch` binding, headers, protocol and temporality, and none
inheriting the primary's `OTEL_EXPORTER_OTLP_*` variables. This is
OpenTelemetry's standard model of several span and log record processors and
several metric readers on one provider, each reader with its own
temporality:

```ts
options: (env) => ({
  serviceName: "api",
  environment: env.ENVIRONMENT,
  env,
  exporter: {
    name: "primary",
    endpoint: "http://otlp-a:4318",
    fetch: (req) => env.OTLP_A.fetch(req),
    temporalityPreference: "cumulative",
  },
  additionalExporters: [
    {
      name: "secondary",
      endpoint: "http://otlp-b:4318",
      fetch: (req) => env.OTLP_B.fetch(req),
      temporalityPreference: "delta",
    },
  ],
}),
```

The Workers-specific part is the flush deadline under `ctx.waitUntil`: all
signals flush concurrently, and each additional exporter gets a bounded share
of the remaining deadline, so a hanging or retrying additional exporter never
blocks, starves, or drops the primary exporter.

## Metrics

Metrics are CUMULATIVE, which Prometheus' OTLP receiver requires, unless
`exporter.temporalityPreference` or
`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` says `delta` or
`lowmemory`. A periodic reader cannot work in a Worker, since a timer runs
only while an invocation is alive, so `FlushMetricReader` collects on flush
with snapshot-diffing dirty tracking:

- Plain `setup()` defaults `metricsFlushIntervalMillis` to `0`: read-only
  invocations skip unchanged CUMULATIVE snapshots (0 `/v1/metrics` POSTs),
  while changed values, new pending exemplars, failed-export retries, and
  `DELTA` snapshots export within the event.
- `instrument()` with `instrumentServe` enabled (`serve !== false`) defaults
  `metricsFlushIntervalMillis` to `15000` ms so per-request HTTP RED metrics
  are batched, while `queue` and `scheduled` flushes set `forceMetrics: true`
  so mixed Workers never lose queue or cron counts to the `fetch` throttle.
- Calling plain `setup()` together with `instrumentServe` without setting an
  explicit `metricsFlushIntervalMillis` exports changed HTTP metrics on every
  request.

Traces and logs export on every flush.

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

The package's own suite runs a Worker, a Durable Object, a RUM proxy, and an
Effect `HttpRouter` app (`instrument({ serve: false })`) under a real workerd
(`src/workerd.test.ts`) and checks what reaches an OTLP sink.

## Known limitations

- `Date.now()` and `performance.now()` advance only across I/O in workerd, so
  a span that does only CPU work has a duration of 0.
- Each isolate is a separate `service.instance.id` with its own cumulative
  series. Prometheus sees a new series per isolate, and any measurements
  buffered during a throttled `fetch` window are lost if the isolate is
  evicted before the next metric export.
- A span that ends after its invocation's flush, such as the server span of
  a streamed HTML or event-stream body, is exported by a later flush in the
  same isolate.
- Every isolate emits the `o11y.telemetry.configured` canary once. Set
  `startupSummary: false` to leave it out.
- The `nodejs_compat` or `nodejs_als` flag is required.
