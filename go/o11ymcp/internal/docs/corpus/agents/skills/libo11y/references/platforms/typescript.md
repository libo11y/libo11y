# TypeScript on Bun and Node (`@libo11y/server`)

Runs on Bun 1.3.13 and Node 24. All `@libo11y/*` TypeScript packages release in lockstep on `ts/v*`; keep every `@libo11y/*` dependency in `package.json` on the same version.

## Install

```sh
npm install @libo11y/server
npm install --save-dev @libo11y/test
# Add @libo11y/core directly if importing forceEmit, startRecord, or currentRecord:
npm install @libo11y/core
```

`@opentelemetry/api` (`>=1.10.0 <1.11.0`) is a peer dependency installed automatically by npm 7+ and Bun.

## Setup and HTTP instrumentation

Call `setup(...)` once at process startup (emits the `o11y.telemetry.configured` canary and installs global providers and `AsyncLocalStorage` context manager). Call `createTelemetry(...)` for isolated handles.

- `instrumentServe(handler, opts)` wraps fetch-style servers (`Bun.serve`, Hono, Elysia, `node:http` adapters) with `route`, `publicEndpoint`, `ignorePaths`, `serverTiming`, `canonicalLine` (needs `telemetry`), and `watchBody`.
- `instrumentFetch(fetchImpl, opts)` wraps outbound `fetch` without global monkey-patching, with `peerService` and `propagate`.
- `loadAppRegistry(path)` loads `o11y-registry.yaml`.
- `shutdownOnSignals(telemetry, { beforeShutdown })` drains the server and telemetry under one deadline.

<!-- generated:begin example:ts-server-setup -->
```ts
export async function startServerTelemetry() {
  const telemetry = await createTelemetry({
    serviceName: "checkout",
    environment: "production",
    hermetic: true,
    console: false,
    runtimeMetrics: false,
  });

  const upstream = instrumentFetch(fetch, { telemetry, peerService: "inventory" });

  const handler = instrumentServe(
    async () => {
      currentRecord().set({ "checkout.order.id": "ord-42" });
      await upstream("http://inventory.internal/stock");
      telemetry.logger.info("stock loaded");
      return new Response("<h1>Order</h1>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
    {
      telemetry,
      route: () => "/orders/:id",
      serverTiming: true,
      canonicalLine: true,
      ignorePaths: ["/healthz"],
    },
  );

  return { telemetry, handler };
}
```
<!-- generated:end example:ts-server-setup -->

Notes:
- OTLP protocol supports `http/protobuf` (default) and `http/json`; `grpc` fails with `UNSUPPORTED_PROTOCOL`.
- `piiHashKey` MUST be a `Uint8Array` (or `Buffer`) of at least 32 bytes, never a string.
- Pass `runtimeMetrics: false` on isolated `createTelemetry` handles to avoid upstream's `require-in-the-middle` hook.

## Detached context across queues and jobs

`@libo11y/core` (from `0.9.0`) carries trace context through queues, jobs, and outbox rows. Its carrier text matches Go's byte for byte.

- `captureContext(telemetry?, ctx?)` returns a `Carrier` holding the active span context and egress-filtered baggage. It returns `ZERO_CARRIER` when there is no valid span or the telemetry is disabled. `isZeroCarrier` tests for it.
- `serializeCarrier(carrier)` writes the Go-compatible text form, and the zero carrier serializes to `""`. `parseCarrier(text)` returns `undefined` for invalid text. `parseCarrierStrict(text)` throws `O11yError` with code `"INVALID_CARRIER"` instead. Text longer than `MAX_CARRIER_BYTES` (32 KiB) is invalid.
- `startLinkedSpan(telemetry, carrier, name, options?)` starts a new root span linked to the captured span and returns `{ context, span }`. It merges the carrier's baggage over the caller's. A zero carrier starts an unlinked root span.
- `linksFromCarriers(carriers)` turns many carriers into deduplicated span links, for a consumer that handles a batch.

## Edge runtimes (`@libo11y/core/edge`)

`@libo11y/core/edge` (from `0.9.0`) imports no Node builtin and reads no `process` global, so Cloudflare Workers, Deno, Bun, and Node bundle it cleanly. It exports `instrumentServe`, `instrumentFetch`, `setRoute`, `OtlpProtobufMetricsSerializer`, the Cloudflare span-convention builders, and the queue carrier codec (`attachQueueCarrier`, `extractQueueCarrier`, `batchQueueMessages`, `DEFAULT_CARRIER_FIELD`). The HTTP helpers keep the `"@libo11y/server"` instrumentation scope, and `@libo11y/server/edge` re-exports them unchanged.

## Cloudflare Workers (`@libo11y/workers`)

`@libo11y/workers` binds `@libo11y/core` to a workerd isolate. It needs the `nodejs_compat` or `nodejs_als` compatibility flag. Effect applications use the matching combinators in `@libo11y/effect`.

- `instrument(handler, { options: (env) => ({ ... }) })` wraps the exported handler object. It sets telemetry up once per isolate, runs each invocation in a span, and flushes through `ctx.waitUntil`. `fetch` runs through `instrumentServe`. Pass `serve: false` when a framework owns its own HTTP server spans. `queue` gets a `CONSUMER` span linked to the `_o11y` carriers in message bodies, and `scheduled` gets a `SERVER` span.
- Code that manages its own spans calls `setup(options)` inside a handler, never at module scope, and `scheduleFlush(ctx, telemetry)` after the work.
- Durable Objects (from `0.9.0`): `traceDurableObjectMethod` and `traceDurableObjectMethods` wrap object methods in `SERVER` spans named `"<Class>/<method>"`. `traceDurableObjectCall` and `traceDurableObjectStub` wrap caller-side calls in `CLIENT` spans and inject W3C trace headers on `stub.fetch(...)`. `enrichDurableObjectSpan(span, className)` adds `o11y.durable_object.class` to an existing span without opening another.
- `traceAlarm`, `traceScheduled`, and `traceQueueBatch` (from `0.9.0`) start root spans for alarms, cron triggers, and queue batches. `traceAlarm` links the detached carriers passed as `carriers`, and `traceQueueBatch` links the `_o11y` carriers it finds in the batch. Producers attach a carrier to each message with `attachQueueCarrier`, which leaves a message unchanged when the carrier would push it past 120,000 bytes. `batchQueueMessages` splits messages into batches under the Cloudflare Queues limits.
- `createRumProxy` and `proxyRum` forward same-origin `/_o11y/...` requests to `o11yrum-gateway`. With `trustedEdge: { secret }` the proxy sends the hop secret in `x-o11y-edge-secret` by default and sets `cf-ipcountry` from `request.cf.country`, for a gateway listener under `edge.trusted_ingresses` ([../rum/gateway.md](../rum/gateway.md)).
- `setup()` defaults `metricsFlushIntervalMillis` to `0`, which collects metrics on every flush and skips the export when no cumulative value changed. `instrument()` with `serve` defaults it to `15000`.

## Testing with `@libo11y/test`

`createRecorder` builds a hermetic, global-free telemetry handle safe in parallel tests (`node:test` and `bun test`).

<!-- generated:begin example:ts-server-test -->
```ts
const rec = await createRecorder({ serviceName: "checkout" });
try {
  const handler = instrumentServe(
    async () => {
      currentRecord().set({ "checkout.order.id": "ord-42" });
      rec.telemetry.logger.info("order loaded");
      return new Response("<h1>Order</h1>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
    {
      telemetry: rec.telemetry,
      route: () => "/orders/:id",
      serverTiming: true,
      canonicalLine: true,
    },
  );

  const res = await handler(new Request("http://checkout.test/orders/ord-42"));
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("server-timing")?.includes("traceparent"));
  await rec.assertConforms();
} finally {
  await rec.shutdown();
}
```
<!-- generated:end example:ts-server-test -->
