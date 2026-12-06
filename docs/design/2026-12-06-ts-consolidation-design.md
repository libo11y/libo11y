# libo11y TypeScript Consolidation Design

Date: 2026-12-06. Status: approved by the owner after Council Round 4 (Revision 4; owner ruled Position A on browser/RN redirect residuals).

## Goal

Make libo11y TypeScript one coherent, idiomatic member of the libo11y family, eliminating duplicated
mechanisms inside `ts/packages/*` and removing library-shaped telemetry glue from Teeming.

Every mechanism gets one owner:

1. Shared OTLP export policy (configuration and endpoint resolution, retry classification and
   backoff, partial success handling, compression, deadlines/abort, and serializers including
   protobuf metrics), edge HTTP instrumentation, Workers/Durable Object/queue/cron span conventions
   and queue carrier codec, and detached trace context propagation live once in `@libo11y/core`
   (via tree-shakable subpath exports so browser bundles never pull server/edge code).
2. Runtime and framework packages (`@libo11y/server`, `@libo11y/web`, `@libo11y/webext`,
   `@libo11y/react-native`, `@libo11y/workers`, `@libo11y/effect`, `@libo11y/rum-expo-router`) are
   thin, idiomatic adapters over `@libo11y/core` and upstream OpenTelemetry JS.
3. Cross-language contracts (`docs/DESIGN.md`, `spec/registry`, `conformance/vectors/`,
   `docs/PARITY.md`, `docs/RUM.md`, `README.md`, `agents/`) are updated in lockstep with
   implementation, and real cross-language gaps receive tracked GitHub issues.
4. `go/o11yrum` accepts Metro Source Map v3 index maps (storing rollback-readable flat v3 maps) and
   adds opt-in, per-ingress trusted-edge authentication for Worker-to-gateway hops without touching
   existing callers.
5. Teeming migrates to `ts/v0.9.0` and deletes its library-shaped code, redeploying and verifying
   staging end to end.

## Where things stand

Verified against all three repositories on 2026-12-06:

- **libo11y** (`/fast/code/libo11y`, `main` at `dcd9e036`, tags `ts/v0.8.0`, `go/o11yrum/v0.8.0`,
  `go/v0.6.0`):
  - 17 lockstep TypeScript packages at `0.8.0` (`@libo11y/mcp` is on a separate `go/o11ymcp/v0.2.0`
    version line and out of scope).
  - Latest published npm version for the 15 existing packages is `0.7.0`. `ts/v0.8.0` failed npm
    publishing on npm/cli#9969; its tarballs live on the `ts/v0.8.0` GitHub Release.
    `@libo11y/workers` and `@libo11y/effect` have never been published to npm. `README.md` (lines
    317-321) and `docs/RUM.md` (lines 85-90) inaccurately claim 0.8.0 is on npm; `README.md` (lines
    756-767) also still lists 13 packages and spec `1.3.0`.
  - OTLP policy is duplicated across three transports:
    - `ts/packages/server/src/otlp-transport.ts` reimplements `@opentelemetry/otlp-exporter-base@0.301.1`
      Node HTTP + retrying transport with five documented guarantees (lines 9-24: whole-attempt
      timeout, abortable in-flight work and retry waits, `Agent` destruction on shutdown, shared
      lazy agent loading, and timer clamping to `2**31 - 1`), allows 5 retries after the initial
      attempt (`attempts = 5`, lines 183-214) with attempt timeout computed before backoff wait, and
      `server/src/exporters.ts` wraps `convertLegacyHttpOptions` for mTLS and custom CA
      (`OTEL_EXPORTER_OTLP_*_CERTIFICATE` / `CLIENT_*`).
    - `ts/packages/web/src/transport/` implements fetch + gzip (default `"gzip"`) + strict RFC 9110
      `Retry-After` (on 429/503 only, acting as floor over full-jitter backoff) + 408/429/502/503/504
      retry + keepalive/sendBeacon + pristine fetch + persisted IndexedDB/memory queue + consent
      gate. It reads only endpoint and protocol from `options.env` (`endpoints.ts:46-50`,
      `env.ts:16`), taking headers, compression, timeout, and temporality from explicit code
      options, and cancels response bodies without inspecting `partialSuccess`.
    - `ts/packages/workers/src/exporters.ts` implements single-shot fetch (no retries, no
      `partialSuccess` inspection), default compression `"none"`, and reads all
      `OTEL_EXPORTER_OTLP_*` env vars from Worker `env` bindings.
    - `OTEL_EXPORTER_OTLP_*` resolution has drifted across `core/src/config.ts`, `server`, `web`,
      `workers`, `react-native/src/setup.ts`, and `rum/src/core-setup.ts`.
  - `@libo11y/workers` depends on `@libo11y/server` solely to import `@libo11y/server/edge`
    (`instrumentServe`, `instrumentFetch`, `setRoute`, `OtlpProtobufMetricsSerializer`). That
    closure has zero Node builtins and zero `process` references, and emits spans/metrics under
    scope `"@libo11y/server"` with the lockstep package version.
  - TypeScript is the only language in the 9-language family without `detached` context propagation
    (`Carrier` / `Capture` / `StartLinked` in `docs/PARITY.md` is `full` in Go, Zig, Python, C,
    Rust, Ruby, Java, and .NET, and `planned` in TypeScript).
  - `@libo11y/workers`' `FlushMetricReader` has no dirty tracking: `metricsFlushIntervalMillis: 0`
    re-exports unchanged cumulative series on every later event, while `15000` can lose counts
    recorded within 15 s of isolate eviction.
  - `@libo11y/effect/src/metrics.ts` bridges `Metric.MetricRegistry` by wrapping `hooks.update` /
    `hooks.modify` for non-gauges and polling `hooks.get` only for gauges. `Metric.registerUnsafe`
    in Effect 4.2.0 (`effect/src/Metric.ts:1744-1759`) sets `update: constVoid, modify: constVoid`,
    so non-gauge series registered via `registerUnsafe` are silently dropped. `logger.ts:140` also
    reads `Tracer.ParentSpan` without skipping spans annotated with `Tracer.DisablePropagation`.
  - `ts/scripts/release.ts` (`stageExport`, lines 100-106) only rewrites string `exports` targets
    from `./src/*.ts` to `{ types: "./dist/*.d.ts", default: "./dist/*.js" }` and leaves nested
    condition objects untouched. `ts/scripts/size.ts` (`workspaceResolver`, lines 143-148) likewise
    assumes string-only export targets.
  - `go/o11yrum` (`go/o11yrum/v0.8.0`, requiring `github.com/libo11y/libo11y/go v0.5.0`) rejects
    Source Map v3 index maps (`raw.Sections != nil` -> `ErrIndexMap`) and stores uploaded maps
    verbatim in S3, reparsing them on symbolication. Proxy trust is global IP/CIDR-only on a single
    ingest listener (`:8080`).
- **Teeming** (`/home/jamesainslie/.t3f/projects/openchat`, authoritative local `main` updated to
  `48cd75f` (re-checked on 2026-12-06, 20 local commits ahead of `origin/main` including
  `23e868e`, `aa403ca`, `2af538c`, `d64515d`, `af3620a`, `5381551`, `eeae9bb`, `fb09ad7`,
  `82bbb05`, `b5bd14f`, `5a3f52c`, `48cd75f`; re-check again before migration and keep any PR
  branch local if prerequisites are unpublished on `origin/main`):
  - Root `package.json` `overrides` pin all 14 `@libo11y/*` packages to `ts/v0.8.0` tarballs.
  - Server uses Effect `4.2.0`, `@effect/opentelemetry 4.2.0`, `@effect/sql-pg 4.2.0`, and Alchemy
    `2.0.0-beta.88` (no `wrangler.toml`). Worker sets `observability: { enabled: true }` (logs
    only). OTLP and RUM gateway traffic reaches `eks-1` privately through Workers VPC Services
    (`env.OTLP` -> `alloy.o11y.svc.cluster.local:4318`, `env.RUM_GATEWAY` ->
    `o11yrum-gateway.o11y-rum.svc.cluster.local:8080`) over the stage's `cloudflared` tunnel.
    Teeming's `infra/eks1.ts:226-238` `cloudflared-egress` `NetworkPolicy` currently allows TCP
    egress to `o11yrum-gateway` on port `8080` only.
  - Library-shaped code in Teeming server: `rumProxy.ts`, `telemetry.ts` (`traceMethods`,
    `traceDurableObjectCall`, `traceDurableObjectStub`, `observeRpcHandlers`, `traceAlarm`,
    `traceCron`, `traceQueueBatch`, `parentSqlConnectSpans`, `METRICS_FLUSH_INTERVAL_MILLIS = 15_000`,
    per-request `forceFlush` wiring).
  - Client has 4 HTTP Effect RPC clients (`api.ts`, `searchApi.ts` via `lib/http.ts`; `adminApi.ts`
    and `files.ts` using `FetchHttpClient.layer` directly, bypassing `lib/http.ts` and emitting
    unexported `b3` + `traceparent` headers) plus the channel WebSocket (`packages/api/src/channelConnection.ts`
    using `RpcClient.layerProtocolSocket` + `RpcSerialization.layerJson`).
  - Client telemetry boilerplate (`runtime.tsx`, `runtime.native.tsx`, `dark.ts`, `safe.ts`) loads
    `@libo11y/rum` lazily after first paint on web, buffers up to 20 startup errors, preserves
    `data-o11y-mask` on web and `taps({ accessibilityNames: false })` on native, and flattens Metro
    index source maps in `scripts/flatten-source-map.ts`.
  - No trace context travels through outbox rows or Cloudflare Queue messages.
- **ainslies** (`/fast/code/ainslies`, `origin/main` at `163cb6b0`, PR #988 at `419fcbcc`):
  - `o11yrum-gateway` runs 2 replicas with `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`) on
    `eks-1` (`o11y-rum` namespace, pinned `0.8.0@sha256:654e99e1...`), listening on `:8080`
    (ingest), `:9464` (Prometheus), `:9090` (replay-read), and `:6060` (pprof).
  - Every `eks-1` pod (edge Envoy, `teeming-staging` `cloudflared`, `teeming-prod` `cloudflared`,
    `o11y-rum-load`) arrives on `:8080` from dynamic pod IPs in `10.40.0.0/16` (`trusted_proxies`).
    No existing gateway-observable property uniquely isolates `teeming-staging` from `teeming-prod`
    and other Teeming stages across web, mobile, and sourcemap upload traffic.
  - Tempo already runs `metricsGenerator.processor.span_metrics` with `deployment.environment.name`,
    `http.route`, and `k8s.namespace.name`.

## Findings that shaped the design

1. **Cloudflare native Workers tracing and Alchemy spans cannot cover Teeming's gaps.**
   - Cloudflare's native tracing exports to Cloudflare's dashboard or a public HTTPS OTLP
     destination; it cannot export over a Workers VPC Service binding (`env.OTLP`) through
     `cloudflared` to private `alloy.o11y.svc.cluster.local:4318`. Native spans would never reach
     Tempo or join libo11y's traces in Teeming's configuration.
   - In Alchemy (`@alchemy.run/cloudflare-runtime@2.0.0-beta.88`), `DurableObjectBridge.ts:327`
     only propagates the parent span without opening a caller-side client span (leaving DO wall-
     clock duration invisible because workerd freezes DO clocks during synchronous JS), and
     `AlarmCallback.ts:219` drops `ParentSpan`. Therefore libo11y must emit the missing Durable
     Object caller/method, alarm, cron, and queue spans while obeying enrich-not-duplicate when
     Effect already opens a span (Effect `HttpServer`, Effect `RpcServer` inside `RpcDurableObject`).
2. **Semconv 1.41.0 RPC attributes use `rpc.system.name` and `<Class>/<method>`, never `rpc.service`.**
   - `spec/registry/manifest.yaml:12` pins `semconv_version: 1.41.0`. Across the libo11y family
     (`go/o11yconnect/canonical.go:83-84`, `ts/packages/rum-connect/src/naming.ts:3,9`), RPC spans
     are named `<service>/<method>` with `rpc.system.name` and `rpc.method: "<service>/<method>"`,
     never `rpc.system` or `rpc.service`. Durable Object spans follow this exact convention plus
     `o11y.durable_object.class` for uniform DO class filtering across RPC, method, and alarm spans.
3. **`sql.connect` orphan root spans are generic to `@effect/sql-pg`, not Alchemy-specific.** In
   `@effect/sql-pg@4.2.0` (`PgPool.ts:236-237`), `PgPool.make` unconditionally provides
   `rootConnectSpan = true` around `PgConnection.make(options)`, forcing every pooled connection's
   `sql.connect` span to be a detached root span ignoring both Effect and ambient OTel parents.
   Alchemy's `DeferredClient` (`@alchemy.run/sql@2.0.0-beta.88`) exacerbates visibility by opening a
   per-execution pool and running inner query forwarding with `TracerEnabled = false` (so `PgPool`'s
   linked `db.connect` child span never fires). Because the root cause is in `@effect/sql-pg`'s pool
   open path, `@libo11y/effect` provides an opt-in option (`sql: { parentConnectSpans: true }`) and
   we file an upstream `@effect/sql-pg` issue proposing configurable connect-span parenting.
4. **WHATWG `URL.origin` does not equate `wss:` with `https:`, and Fetch redirect behavior differs by runtime.**
   - Verified in Node 24.16 and Bun 1.3.13: `new URL("wss://api.staging.teeming.io/c").origin` is
     `"wss://api.staging.teeming.io"`, not `"https://api.staging.teeming.io"`. The destination gate
     for WebSocket URLs must explicitly map `wss://host[:port]` to `https://host[:port]` and
     `ws://host[:port]` to `http://host[:port]` (never downgrading `https:` to `ws:`), while still
     honoring explicit `ws:`/`wss:` allowlist entries.
   - Under WHATWG Fetch, calling `fetch(url, { redirect: "manual" })` in a real browser returns an
     `opaqueredirect` response (`status: 0`, empty `Location`), breaking any redirected request; on
     bare React Native, `whatwg-fetch` runs over `XMLHttpRequest` and ignores `redirect` mode.
     Only non-browser runtimes (Node, Bun, Workers) expose real `3xx` + `Location` responses under
     `redirect: "manual"`. Therefore `@libo11y/effect` handles redirects explicitly per runtime
     (using an explicit `PropagationConfig.runtime: "browser" | "react-native" | "server"` tag
     rather than `typeof window !== "undefined"`):
     - *Node / Bun / Workers*: hop-by-hop destination-gate validation (`redirect: "manual"`,
       stripping all configured `propagator.fields()` on unapproved/ignored hops).
     - *Browser Effect RPC (`rpcProtocolHttpLayer`)*: sets `redirect: "error"` by default
       (overridable via `redirect: "follow"`), because Effect HTTP RPC POST endpoints do not
       legitimately redirect, preventing BOTH cross-origin redirects (even to permissive-CORS
       targets) AND same-origin redirects to ignored URLs from ever carrying trace headers past the
       destination gate.
     - *Generic browser `httpClientLayer` (non-RPC) & `@libo11y/web` `fetch.ts`*: preserves
       `redirect: "follow"` by default (matching `0.7.0`/`0.8.0` compatibility so telemetry never
       breaks redirecting GETs) with opt-in `redirect: "error"`, documenting the browser Fetch API
       residual (a permissive-CORS redirect target or same-origin redirect to an ignored URL can
       receive headers when `redirect: "follow"` is active) in `docs/DESIGN.md` and `docs/PARITY.md`.
     - *Bare React Native*: `whatwg-fetch` over `XMLHttpRequest` cannot enforce `redirect: "manual"`
       or `redirect: "error"` in JS; documented as a platform residual in `docs/DESIGN.md` and
       `docs/PARITY.md` (with a tracked issue), requiring `propagateTo` to list only trusted
       non-redirecting API origins (identical to `@libo11y/react-native` `0.7.0`/`0.8.0`).
5. **Bare React Native `whatwg-fetch` runs over `XMLHttpRequest`.** In
   `ts/packages/react-native/src/instrumentation/network.ts:4-9, 45-67`, `installNetworkInstrumentation`
   suppresses duplicate XHR spans during `fetch` calls using an internal `depth` counter incremented
   only inside its wrapped `fetch`. If `@libo11y/effect` invoked raw unpatched `fetch` directly on
   bare RN, `depth` would remain `0` and the XHR patch would emit a duplicate XHR span. `@libo11y/react-native`
   must expose an `untracedFetch` wrapper guarded by the same `depth++ / finally { depth-- }`
   counter as `PropagationConfig.fetch`.
6. **Effect `HttpClient` middleware ordering and `RpcClient` envelope fields.**
   - `HttpClient.mapRequest` / `mapRequestEffect` run in `preprocess` *before* `HttpClient.make`
     opens its `SpanKind.CLIENT` span (`HttpClient.ts:829-928`). Header injection must therefore run
     inside `FetchHttpClient.Fetch` when `OtelTracer` has activated the HTTP client span in
     `Otel.context.active()`, with `HttpClient.TracerPropagationEnabled = false`.
   - `RpcClient.ts:306-311` writes `{ traceId, spanId, sampled }` into `RequestEncoded` on both HTTP
     and socket protocols. `RpcServer` HTTP protocol (`RpcServer.ts:1515`) sets
     `supportsSpanPropagation: false` and reads parents strictly from HTTP headers, whereas socket
     protocol (`RpcServer.ts:1968`) sets `supportsSpanPropagation: true` and uses the body fields.
     `Tracer.DisablePropagation` turns spans into `noopSpan`s and suppresses `HttpClient` spans
     (`internal/effect.ts:6162-6195`, `HttpClient.ts:885-890`). For HTTP RPC, stripping trace fields
     at the `RpcSerialization` encode boundary covers BOTH unbatched and batched HTTP RPC without
     interfering with `withBatchSpan`; for socket RPC, gating at `RpcClient.Protocol.send` strips
     envelope trace fields whenever RUM's recording or destination gate is closed.
7. **RUM kill switch vs `RecordingGate`.** In `rum/src/core-setup.ts:698, 870-875`, remote config
   `enabled: false` sets `killed = true` and stops collectors, but does not close
   `gate.recording()`. The shared propagation gate exposed to `@libo11y/effect` (and applied to
   RUM's own fetch/XHR propagation, documented in `ts/CHANGELOG.md` as a fix required by invariant
   1) combines `!sdkDisabled && gate.recording() && !killed`.
8. **Rollback compatibility for uploaded Metro source maps.** `o11yrum-gateway` runs 2 replicas with
   `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`) and stores uploaded maps verbatim in S3. If
   a new gateway stored raw index maps in S3, `v0.8.0` replicas during rolling update or rollback
   would fail with `ErrIndexMap`. Flattening validated index maps to canonical flat v3 JSON
   (preserving top-level `file` and `debugId`) before `store.Put` guarantees zero-downtime rolling
   upgrades and full rollback readability against `v0.8.0`.
9. **Unspoofable per-ingress Worker isolation and authenticated country metadata.**
   - All `eks-1` pods share the VPC CIDR `10.40.0.0/16` on `:8080`. An optional dedicated listener
     port (`edge.trusted_ingresses[]`, e.g. `:8081` backed by its own K8s Service) isolates
     `teeming-staging` via the combination of a Cilium `NetworkPolicy` selecting strictly
     `kubernetes.io/metadata.name: teeming-staging` + `app: cloudflared` (paired with adding port
     `8081` to Teeming's `infra/eks1.ts` `cloudflared-egress`) AND the per-ingress shared secret
     (while `trusted_proxies: ["10.40.0.0/16"]` validates the VPC peer range), leaving `:8080`
     completely untouched.
   - On the Worker hop, the proxy must NEVER forward a client-supplied `CF-IPCountry` header into
     trusted-edge mode: it strips any inbound `cf-ipcountry` and any inbound hop-credential header,
     and populates `cf-ipcountry` strictly from Cloudflare's platform-authenticated
     `request.cf.country`.
10. **Rollback compatibility for Teeming outbox rows and queue messages.** All Teeming queue event
    schemas (`apps/server/src/events.ts`) use Effect `Schema.TaggedStruct` (`onExcessProperty: "ignore"`
    by default). Adding an optional `_o11y` string field carrying the family `Carrier` text is
    ignored by older revisions and absent on pre-deploy rows.

## Decisions

- **D1. Shared OTLP policy in `@libo11y/core/internal`, edge surface and Workers/queue conventions
  in `@libo11y/core/edge`.** No new npm package and no new third-party dependencies in
  `@libo11y/core`. `@libo11y/server/edge` re-exports `@libo11y/core/edge`'s HTTP/protobuf surface
  for compatibility and `@libo11y/workers` drops its dependency on `@libo11y/server`. Code moved
  from `server/edge` keeps its wire instrumentation scope `"@libo11y/server"` and lockstep
  `VERSION`. Workers/DO/alarm/scheduled/queue span-convention builders and the queue carrier codec
  (`DEFAULT_CARRIER_FIELD`, `attachQueueCarrier`, `extractQueueCarrier`) live once in
  `@libo11y/core/edge` so `@libo11y/workers` and `@libo11y/effect` share one owner with zero
  duplication and zero cross-dependency.
- **D2. Compatibility-preserving parameterized OTLP policy, thin runtime senders.** Differences
  required for `0.7.0`/`0.8.0` compatibility or runtime physics are explicit, tested parameters of
  core's shared policy:
  - Env key profiles: `web` and `react-native` default to their released subset (endpoint and
    protocol only); reading `HEADERS`/`COMPRESSION`/`TIMEOUT`/`TEMPORALITY` from `options.env` is
    explicitly opt-in (`envTransportOptions: true`), with both paths tested. `server` and `workers`
    use the full OTLP env set.
  - Retry profiles: `server` keeps its exact released Node retry loop (5 retries after initial send,
    pre-wait attempt timeout, lenient upstream `Retry-After`, 429/502/503/504, 1s-5s +/-20% equal
    jitter) over `node:http` (5 guarantees + mTLS/CA on Node and Bun); `web`/`rn` keeps 408 +
    429/502/503/504, strict RFC 9110 `Retry-After` floor on 429/503, full jitter, keepalive/beacon,
    and persistent queue; `workers` uses bounded retry (max 2 retries / 3 attempts, 200ms-1000ms
    equal jitter) strictly capped within the flush deadline (`scheduleFlush` default `5000 ms`,
    matching `DEFAULT_EXPORT_TIMEOUT_MILLIS = 5000`).
- **D3. Exact Go-compatible detached context (`Carrier`) in `@libo11y/core` with shared conformance
  vectors.** Implement `captureContext`, `parseCarrier`, `serializeCarrier`, `startLinkedSpan`, and
  `linksFromCarriers` matching `go/detached.go` byte for byte:
  - `captureContext` serializes the active span context via W3C `traceparent`/`tracestate`
    independently of the configured propagator, using `telemetry.propagator` only to capture
    egress-filtered `baggage`, and encodes with exact Go `url.Values.Encode()` escaping (32 KiB
    limit, dropping `tracestate` then `baggage`).
  - `startLinkedSpan` starts from the caller's context (stripping only the active span, never
    discarding ambient baggage), merges restored W3C baggage into caller baggage (replacing matching
    keys), and opens a root span with a link to `carrierSpanContext(carrier)`.
  - Generate shared `conformance/vectors/detached-carrier.json` from Go (`go/vectors_internal_test.go`)
    and verify both Go and TypeScript against it.
- **D4. Short-lived isolate contract and single-owner snapshot-diffing `FlushMetricReader`.**
  Document short-lived isolate flushing (including the batched-metrics exception for `instrument()`
  `fetch` handlers, the warning against combining `setup()` flush-on-change with `instrumentServe`
  without an interval, and DELTA drop semantics), `service.instance.id`, and cumulative reset rules
  in `docs/DESIGN.md`. Implement dirty tracking directly inside `FlushMetricReader` by
  fingerprinting the collected `ResourceMetrics` snapshot (no second `MeterProvider` wrapper:
  automatically covers sync instruments, observables, global `metrics.getMeter()`, and
  `ViolationRecorder`):
  - Scope snapshot-diff and in-flight deduplication **strictly to `CUMULATIVE` snapshots**. When
    any collected `MetricData` uses `AggregationTemporality.DELTA` (covering `delta` and
    `lowmemory` preferences) and has data points, treat the collection as unconditionally dirty and
    always export it; document that a failed DELTA export cannot be re-collected and is reported as
    dropped via `ExportWatch` / `SignalReport`.
  - For `CUMULATIVE` snapshots, track in-flight exports synchronously before `await` (preserving
    workerd invocation-local I/O) together with `latestDispatchedKey`: skip a flush ONLY when
    either no export is in flight and `key === lastExportedKey`, OR an export IS in flight and
    `key === latestDispatchedKey` (so read-only invocations never stampede, while an intervening
    value transition such as `1 -> 2 -> 1` while `2` is in flight ALWAYS dispatches `1` and is
    never lost!). Advance `lastExportedKey` only to the collected snapshot when
    `ExportResultCode.SUCCESS` resolves with a newer sequence number (never clearing
    post-collection writes, and retrying failed exports).
  - `setup()` defaults to flush-on-change (`metricsFlushIntervalMillis: 0`); `instrument()` defaults
    `fetch` flushes to `15_000` ms batching (overridable) while `queue`/`scheduled` flushes pass
    `{ forceMetrics: true }` on `WorkersFlushOptions` through an invocation-local
    `AsyncLocalStorage<boolean>` inside `@libo11y/workers` (never mutating core's `LifecycleOptions`
    or relying on `MetricReader.forceFlush()` forwarding options) so mixed Workers do not lose
    queue/cron counts to the `fetch` throttle. Recommend collector-side `spanmetrics` in this design
    doc only; add no span-to-metric code to any package.
- **D5. Semconv 1.41.0 Workers & Effect primitives (enrich-not-duplicate).** Durable Object spans
  use `rpc.system.name: "cloudflare_durable_object"`, `rpc.method: "${className}/${method}"`, span
  name `${className}/${method}`, and `o11y.durable_object.class: className` (no `rpc.service`).
  Both `alarm` and `scheduled` use `SpanKind.SERVER` uniformly (both are timer-triggered invocation
  roots with `faas.trigger: "timer"`). `instrument(handler, { serve: false })` supports framework
  HTTP servers first-class. `enrichDurableObjectSpan` / `enrichDurableObjectRpc` annotate existing
  spans with `o11y.durable_object.class` without opening duplicates. Wire instrumentation scopes
  are explicitly documented per adapter: `"@libo11y/server"` for `@libo11y/core/edge` HTTP helpers,
  `"@libo11y/workers"` for `@libo11y/workers` primitives, and `"effect"` (from `@effect/opentelemetry`
  `OtelTracer`) for `@libo11y/effect` combinators.
- **D6. Authenticated RUM proxy helper in `@libo11y/workers`.** `createRumProxy` / `proxyRum`
  replaces Teeming's `rumProxy.ts`, always strips untrusted forwarding headers, inbound
  `cf-ipcountry`, and any inbound hop-credential header, preserves `authorization` only on `POST` to
  `/_o11y/v1/{sourcemaps,dsyms}`, rebuilds `x-forwarded-for` from `cf-connecting-ip`, and when
  `trustedEdge` is configured populates `cf-ipcountry` strictly from Cloudflare's
  `request.cf.country` and adds the configured hop-credential header.
- **D7. Effect client single-carrier gated propagation (runtime-explicit redirect handling,
  full `propagator.fields()` gating, write-time WebSocket revocation gating & bare-RN-safe) + live
  `TelemetryRef`.** `@libo11y/effect` reads RUM's recording (`!sdkDisabled && gate.recording() && !killed`),
  destination (`ws:`/`wss:` scheme mapping), ignore, explicit `runtime` tag (`"browser"` |
  `"react-native"` | `"server"`), and unpatched/depth-guarded `fetch` config via core's
  `Symbol.for("libo11y.propagation")` hook. `httpClientLayer` sets
  `HttpClient.TracerPropagationEnabled = false`, uses `untracedFetch` (RN) / `pristineFetch` (web),
  clears all configured `propagator.fields()` headers on blocked requests and before injection, and
  applies runtime-explicit redirect handling (hop-by-hop validation on Node/Bun/Workers;
  `redirect: "error"` by default on browser `rpcProtocolHttpLayer` and opt-in on generic browser
  `httpClientLayer`, with browser/RN residuals documented in `docs/DESIGN.md` and `docs/PARITY.md`).
  HTTP RPC strips body trace fields at the `RpcSerialization` encode boundary (covering both
  unbatched HTTP RPC with direct parent ancestry and batched HTTP RPC with linked `RpcClient.batch`
  ancestry). Socket RPC gates envelope trace fields at `RpcClient.Protocol.send` (optional helper
  for custom protocols) AND at the synchronous `ws.send()` wire boundary via a
  `Socket.WebSocketConstructor` layer (`webSocketConstructorLayer(telemetryOrRef)` /
  `gateWebSocketConstructor`), which runs after Effect's `latch.whenOpen` resumes so frames queued
  while a WebSocket is opening or reconnecting can never leave with trace fields after consent
  revocation, and composes directly into Teeming's `channelLink.ts` without modifying
  `channelConnection.ts`. `httpClientLayer` accepts optional `propagatorFields` so custom propagator
  headers are stripped even before lazy telemetry finishes loading. `clientLayer(telemetryRef)` uses
  `OtelTracer.layerWithoutOtelTracer` with a dynamic delegating tracer, logger, and metrics bridge
  so lazy post-first-paint web setup works cleanly.
- **D8. Effect metrics internal isolation + `registerUnsafe` pull support + `sql.connect` option.**
  Keep Effect `MetricRegistry` internals isolated in `ts/packages/effect/src/metrics.ts`, add
  `ObservableCounter`/`ObservableUpDownCounter` bridging for `Metric.registerUnsafe` pull-only
  `Counter`/`Frequency` series, add `metrics-internals.test.ts` loud upgrade canary, fix
  `logger.ts` `DisablePropagation` skipping, and add `sql: { parentConnectSpans: true }` on
  `@libo11y/effect` `layer()`.
- **D9. Universal Expo subpath export on `@libo11y/rum-expo-router/universal`.** Conditional
  `exports` (`types`, `browser`, `react-native`, `default` with `browser` before `react-native` so
  Metro configs asserting both on web pick web) pointing to plain `.ts` files (`universal.ts`,
  `universal-web.ts`, `universal-native.ts`, using `React.createElement` just like `@libo11y/rum-react`
  and `@libo11y/rum-react-native` so `tsconfig.base.json` and `release.ts`'s `.ts` stale-output
  checks stay untouched, avoiding app-only `.web.ts`/`.native.ts` extensions, with both
  implementations `satisfies` the shared `universal.ts` contract). Update `ts/scripts/release.ts`
  (`stageExport` recursive condition-object rewriting) and `ts/scripts/size.ts` to handle nested
  condition objects. Preserves after-first-paint dynamic `import("@libo11y/rum")` chunking on web,
  bounded consent-respecting startup error buffering, safe-mode fallback, `data-o11y-mask` /
  `taps({ accessibilityNames: false })` controls, and exposes the live `Telemetry` handle for
  `@libo11y/effect`.
- **D10. `go/o11yrum` Metro index map flattening + dedicated-listener trusted-edge mode.**
  `sourcemap.Parse` parses embedded v3 index maps (`sections`) under aggregate limits (rejecting
  remote `url` sections); `serveUpload` flattens index maps to flat v3 JSON (preserving `file` and
  `debugId`) before `store.Put` so `v0.8.0` replicas read them cleanly. `edge.trusted_ingresses[]`
  binds optional dedicated listener(s) that verify BOTH constant-time shared secret AND peer CIDR
  before anything else (including on `OPTIONS` preflights, returning CORS headers once verified),
  rejecting failures with `401`/`403` and never falling through to legacy proxy trust, and reloading
  `secret_file` on `SIGHUP` even when `replay.read_token_file` is empty. Zero changes to parent
  `go/` module.
- **D11. Self-service npm bootstrap with distinct `0.0.0` placeholder via `portal-account-setup`.**
  Before bumping to `0.9.0`, publish zero-dependency `0.0.0` placeholders for `@libo11y/workers`
  and `@libo11y/effect` and attach GitHub OIDC trusted publishers via the `portal-account-setup` npm
  runbook (asking the owner only for one passkey `auth/cli` URL approval with the 5-minute skip).
  Then bump all 17 packages to `0.9.0`, run `scripts/ts-npm-plan.sh plan`, and verify the plan
  outputs `publish` for ALL 17 packages (including `@libo11y/workers@0.9.0` and
  `@libo11y/effect@0.9.0`) before tagging `ts/v0.9.0`.

## Target package shape and layering

```mermaid
flowchart LR
  spec["@libo11y/spec"]
  core["@libo11y/core (root, /testing, /internal, /edge)"]
  server["@libo11y/server (node:http + /edge compat re-export)"]
  web["@libo11y/web (browser fetch/beacon/IDB/consent)"]
  webext["@libo11y/webext"]
  rn["@libo11y/react-native (Hermes + Libo11yNative + untracedFetch)"]
  workers["@libo11y/workers (fetch/DO/queue/cron/RUM proxy)"]
  effect["@libo11y/effect (Effect 4 server & client)"]
  rum["@libo11y/rum"]
  rumreact["@libo11y/rum-react"]
  rumrn["@libo11y/rum-react-native"]
  rumexpo["@libo11y/rum-expo-router (. and /universal)"]

  spec --> core
  core --> server
  core --> web
  core --> workers
  core --> effect
  web --> webext
  web --> rn
  web --> rum
  rum --> rumreact
  rum --> rumrn
  rn --> rumrn
  rum -. peer .-> rumexpo
  rumreact -. optional peer .-> rumexpo
  rumrn -. optional peer .-> rumexpo
```

Key structural changes from `ts/v0.8.0`:

- `@libo11y/workers` **no longer depends on `@libo11y/server`**.
- `@libo11y/core` gains two subpath exports:
  - `@libo11y/core/edge` (public): `instrumentServe`, `setRoute`, `ServeOptions`, `instrumentFetch`,
    `FetchOptions`, `OtlpProtobufMetricsSerializer`, plus the single-owner Workers/DO/alarm/scheduled/queue
    span-convention builders and byte-aware queue carrier codec (`DEFAULT_CARRIER_FIELD`,
    `DEFAULT_QUEUE_MESSAGE_MAX_BYTES`, `DEFAULT_QUEUE_BATCH_MAX_BYTES`, `attachQueueCarrier`,
    `extractQueueCarrier`, `batchQueueMessages`, `durableObjectSpanSpec`, `alarmSpanSpec`,
    `scheduledSpanSpec`, `queueBatchSpanSpec`). Browser packages never import this subpath.
  - `@libo11y/core/internal` (internal, matched by `api-reports.test.ts`'s internal-boundary regex):
    shared OTLP policy (`resolveOtlpSignalConfig`, `parseOtlpHeaders`, `classifyHttpStatus`,
    `parseRetryAfter`, `computeBackoff`, `nextRetryDelay`, `retryOtlpSend`, `inspectPartialSuccess`,
    `gzipBytes`, `combineAbortSignals`, `clampTimerMillis`), `PROPAGATION_SYMBOL` metadata
    contract, and `LOG_PROCESSOR_SYMBOL` (`LogProcessorFactory`, allowing `isolatedFlushes`
    platforms like `@libo11y/workers` to supply an invocation-isolated batching log record
    processor instead of core's cross-flush `CoalescingLogRecordProcessor` without adding bytes
    to browser bundles).
- `@libo11y/core` root gains the family-standard detached context API (`Carrier`, `captureContext`,
  `parseCarrier`, `serializeCarrier`, `startLinkedSpan`, `linksFromCarriers`, `MAX_CARRIER_BYTES`).
- `@libo11y/rum-expo-router` gains conditional subpath export `./universal` with optional peer
  dependencies on `@libo11y/rum-react` and `@libo11y/rum-react-native` (all existing npm packages;
  no npm package depends on any unpublished package).

### Ownership table: core vs adapters

| Mechanism | Owner | Thin adapter responsibility |
|---|---|---|
| OTLP env & option resolution (`ENDPOINT`, `HEADERS`, `COMPRESSION`, `TIMEOUT`, `PROTOCOL`, `TEMPORALITY`) | `@libo11y/core/internal` | Pass compatibility profile (`envKeys`: endpoint+protocol default for `web`/`rn` with opt-in full set; full set for `server`/`workers`) and defaults (`defaultEndpoint`, `defaultCompression`, `defaultProtocol`, `urlMode`) |
| Retry status classification, `Retry-After` parsing, backoff/jitter, timer clamp, partial-success inspection | `@libo11y/core/internal` | Pass compatibility profile (`server`: 5 retries, pre-wait timeout, upstream-lenient `Retry-After`, equal jitter; `web`/`rn`: `408` + strict RFC 9110 floor on `429`/`503` + full jitter; `workers`: bounded 2 retries inside flush deadline) |
| Compression (`CompressionStream` gzip) & abort/timeout helpers | `@libo11y/core/internal` | `server` keeps `node:zlib.gzip`; `web` skips compression in `"unload"` mode |
| OTLP JSON & Protobuf metric serializers | `@libo11y/core` (JSON) & `@libo11y/core/edge` (Protobuf) | `server` and `workers` import `@libo11y/core/edge`; `web`/`rn` import JSON only |
| Wire HTTP sender | Runtime adapter | `server`: `node:http`/`node:https` (5 guarantees + mTLS/CA); `web`: `pristineFetch` + `keepalive` + `sendBeacon` + `PersistentQueue` + `RecordingGate`; `rn`: `untracedFetch` (`depth`-guarded) + RN storage + `RecordingGate`; `workers`: injectable binding `fetch` raced against timeout |
| Edge HTTP instrumentation & Workers/DO/alarm/scheduled/queue span specs + byte-aware queue carrier codec | `@libo11y/core/edge` (HTTP scope `"@libo11y/server"`) | `@libo11y/server/edge` re-exports HTTP/protobuf surface; `@libo11y/workers` supplies Promise/handler execution (scope `"@libo11y/workers"`); `@libo11y/effect` supplies `Effect.withSpan` execution (scope `"effect"` via `OtelTracer`) |
| Detached trace context `Carrier` (32 KiB Go-encoded query string, egress-filtered baggage, caller baggage merge, span links) | `@libo11y/core` | `@libo11y/workers` & `@libo11y/effect` reuse directly without re-encoding |
| Short-lived snapshot-diffing `FlushMetricReader` & RUM Worker proxy | `@libo11y/workers` | Plain Workers / `ExportedHandler` / `DurableObject` / `Fetcher` APIs; zero `effect` dependency |
| Effect 4 Tracer, Logger, Metrics, SQL connect parenting, redirect-safe client HTTP/WS RPC propagation, Effect combinators | `@libo11y/effect` | Layers, `Scope`, `Effect.withSpan`, `RpcSerialization`, `RpcClient.Protocol`, `FetchHttpClient.Fetch`; zero Promise APIs inside Effect programs |
| Universal Expo setup (deferred web chunk, native Expo setup, consent, safe mode, error buffer, masking controls) | `@libo11y/rum-expo-router/universal` | Teeming provides app config (`settings.ts`), sign-in consent policy (`consent.ts`), and `CrashScreen` |
| Source Map v3 index map parsing/flattening & trusted-edge Worker ingress authentication | `go/o11yrum` | `ainslies` wires dedicated `:8081` Service/NetworkPolicy/ExternalSecret; Teeming opens staging `:8081` egress |

## Cross-language consistency matrix

Legend from `docs/PARITY.md`: `full` = implemented; `idiom` = implemented in a language-native form;
`planned` = not yet implemented; `gap` = runtime or upstream limitation with tracked issue;
`excluded` = deliberately omitted; `N/A` = runtime concept does not apply.

| Behavior | Authoritative contract | Go | TS (target `v0.9.0`) | Zig | Python | C | Rust | Ruby | Java | .NET | Intentional differences / follow-up issues |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Detached context `Carrier` (`Capture`, `StartLinked`, 32 KiB Go query string, filtered baggage, caller baggage merge) | `docs/DESIGN.md`, `go/detached.go`, `conformance/vectors/detached-carrier.json` | `full` | `full` (moved from `planned` in PR 3) | `full` | `full` | `full` | `full` | `full` | `full` | `full` | Closes the last language gap on `detached`; verified against shared Go-generated conformance vectors. |
| OTLP HTTP retry classification, `Retry-After`, backoff, deadlines | OTLP spec, `docs/DESIGN.md` (new section) | `full` (upstream autoexport) | `idiom` (shared core policy; server `node:http`, web `408`+IDB, workers bounded retry) | `full` (ports Go v1.47 policy) | `full` (upstream) | `full` (via Zig) | `full` (upstream; `gap` on export timeouts) | `full` (upstream) | `full` (upstream) | `full` (upstream) | Web retries `408` and persists offline batches (browser network realities, preserved from `0.7.0`); workers caps retry elapsed time inside `waitUntil`. |
| `OTEL_EXPORTER_OTLP_*` env precedence & hermetic isolation | `docs/DESIGN.md` | `full` (`gap`: `OTEL_PROPAGATORS`) | `full` (unified resolver in core; compatibility profiles per runtime) | `idiom` (explicit `o11y.Env`) | `full` | `full` | `full` (`gap`: compression fallback) | `full` | `full` | `full` | Browser/RN default to endpoint+protocol env subset, no `localhost:4318` fallback, `"http/json"`, `"gzip"` for `0.7.0` compatibility; wider env opt-in. |
| Short-lived / serverless flush-on-event, isolate `service.instance.id`, cumulative reset & dirty-aware flush | `docs/DESIGN.md` (new section) | `planned` (issue) | `idiom` (`@libo11y/workers`: `scheduleFlush`, UUIDv4 isolate ID, snapshot-diffing `FlushMetricReader`) | `planned` (issue) | `planned` (issue) | `excluded` (no FaaS runtime target) | `planned` (issue) | `planned` (issue) | `planned` (issue) | `planned` (issue) | File one GitHub issue per applicable non-TS language (Go, Python, Rust, Java, .NET, Ruby, Zig) referencing the new `docs/DESIGN.md` short-lived isolate contract. |
| Queue / messaging consumer context extraction & batch span links | OTel Messaging semconv, `docs/DESIGN.md` | `idiom` (`StartLinked`) | `idiom` (`@libo11y/core` `linksFromCarriers`, `@libo11y/core/edge` queue codec & `batchQueueMessages`, `@libo11y/workers` & `@libo11y/effect` adapters) | `idiom` (`o11y.detached`) | `idiom` (`libo11y.detached`) | `idiom` (`o11y_detached`) | `idiom` (`libo11y::detached`) | `idiom` (`Libo11y::Detached`) | `idiom` (`Detached`) | `idiom` (`Detached`) | Multi-producer batch link (`linksFromCarriers`) and byte-aware queue batcher (`batchQueueMessages`) build on `Carrier`; recorded in `docs/DESIGN.md` and `docs/PARITY.md`. |
| HTTP server/client edge instrumentation | `docs/SPEC.md`, `README.md` principle 3 | `full` (`o11yhttp`) | `idiom` (`@libo11y/core/edge`, re-exported at `@libo11y/server/edge`) | `full` | `full` | `excluded` | `full` | `full` | `full` | `full` | Wire scope stays `"@libo11y/server"` so existing dashboards/queries see no scope break. |
| RUM gateway Source Map v3 index maps & trusted-edge Worker hop | `docs/RUM.md`, `go/o11yrum` | `full` (`go/o11yrum/v0.9.0`) | `idiom` (`@libo11y/workers` `createRumProxy`) | `N/A` | `N/A` | `N/A` | `N/A` | `N/A` | `N/A` | `N/A` | Gateway is single Go service; TS Workers helper pairs with its trusted-edge mode. |
| Framework integration (Effect 4, Universal Expo) | `docs/DESIGN.md`, `docs/PARITY.md` | `N/A` (Go has `o11ygin`/`o11ygrpc`/`o11yconnect`) | `idiom` (`@libo11y/effect`, `@libo11y/rum-expo-router/universal`) | `N/A` | `N/A` | `N/A` | `N/A` | `N/A` | `N/A` | `N/A` | Sub-ecosystem specific; follows each framework's native idiom. |

## Reuse ladder outcome

| Mechanism | Tier 1: Upstream OTel / `@effect/opentelemetry` | Tier 2: Existing libo11y primitive | Tier 3: New code justification |
|---|---|---|---|
| Server OTLP HTTP transport & mTLS | `@opentelemetry/otlp-exporter-base/node-http` `convertLegacyHttpOptions`, `OTLPExporterBase`, `createOtlpNetworkExportDelegate` reused for mTLS/CA and serialization | Existing `server/src/otlp-transport.ts` keeps its 5 documented deltas + 5-retry Node loop | Extract parameterized retry/backoff/env policy to `@libo11y/core/internal` to remove 3-way duplication across `server`, `web`, and `workers` |
| Web & Workers OTLP serializers | `@opentelemetry/otlp-transformer` (`JsonTraceSerializer`, `JsonLogsSerializer`, `ProtobufTraceSerializer`, `ProtobufLogsSerializer`, `ProtobufMetricsSerializer.deserializeResponse`) reused | Existing `OtlpJsonMetricsSerializer` (`core`) and `OtlpProtobufMetricsSerializer` (moved from `server/edge` to `core/edge`) reused | None (pure move + shared policy call) |
| Detached context propagation | OTel `W3CTraceContextPropagator` + `W3CBaggagePropagator` reused for parsing/serialization | Existing `go/detached.go` contract and `@libo11y/core`'s `BaggageEgressPropagator` reused | Implement TS `detached.ts` in `@libo11y/core` + Go conformance vectors (zero upstream equivalent for durable SQL/queue `Carrier` + 32 KiB truncation) |
| Effect 4 Tracer | Upstream `@effect/opentelemetry` `OtelTracer` (`OtelTracer.layer` and `OtelTracer.layerWithoutOtelTracer`) reused directly | Existing `@libo11y/effect` `tracerLayer` reused | Thin wrapper only for opt-in `sql.connect` re-parenting (`@effect/sql-pg` hardcodes `rootConnectSpan = true`) and dynamic `TelemetryRef` delegation |
| Effect 4 Client HTTP/WS RPC propagation | Upstream `HttpClient.TracerPropagationEnabled = false`, `RpcSerialization`, and `RpcClient.Protocol` reused | Existing `@libo11y/web/portable` `shouldPropagate`, `isIgnored`, `pristineFetch`, `@libo11y/react-native` `untracedFetch`, and `telemetry.propagator` reused | Thin `RpcSerialization` encode filter (HTTP, covers unbatched + batched), `RpcClient.Protocol.send` gate (WS), and redirect-safe `FetchHttpClient.Fetch` propagation shim |
| Effect 4 Metrics | Upstream `@effect/opentelemetry` `OtelMetrics.makeProducer` evaluated and rejected: attaches directly to a `MetricReader`, bypassing libo11y's policy `MeterProvider` (sensitivity redaction, schema violations) and exemplar attachment; Effect 4.2 has no public push/listener API | Existing `@libo11y/effect/src/metrics.ts` `BridgeRegistry` reused and isolated | Add `ObservableCounter`/`ObservableUpDownCounter` fallback for `Metric.registerUnsafe` pull-only series + loud upgrade canary test + propose upstream Effect hook |
| Workers DO / alarm / cron / queue spans & byte-aware batching | No upstream OTel JS Cloudflare Workers/DO/Queues instrumentation exists; Cloudflare native tracing cannot reach VPC-only Alloy; Alchemy `DurableObjectBridge.ts:327` opens no client span and `AlarmCallback.ts:219` drops `ParentSpan` | Existing `@libo11y/workers` `instrument.ts`, `@libo11y/core/edge`, and Teeming's proven `queueBatches` (`apps/server/src/outbox.ts:52-73`) generalized into `batchQueueMessages` | Single-owner span-spec builders & byte-aware queue carrier codec in `@libo11y/core/edge` + thin adapters in `workers` and `effect` under `README.md` principle 3's instrumentation exception |
| Workers metrics cadence | OTel JS `MetricReader` base class reused | Existing `FlushMetricReader` in `@libo11y/workers` reused | Add snapshot-diffing dirty tracking inside `FlushMetricReader` (single owner, no second `MeterProvider` wrapper) to prevent both eviction loss and read-only metric floods |
| Universal Expo setup | React Context, ErrorBoundary, `package.json` conditional exports | Existing `@libo11y/rum`, `@libo11y/rum-react`, `@libo11y/rum-react-native/expo`, `@libo11y/rum-expo-router` reused | Thin conditional subpath `./universal` (`universal-web.ts` / `universal-native.ts` using `React.createElement`) replacing Teeming's 4 boilerplate files |
| RUM Worker proxy | Web standard `Request` / `Response` / `Headers` / `Fetcher` + Cloudflare `request.cf.country` | Replaces Teeming's `apps/server/src/rumProxy.ts` | Single reusable `createRumProxy` helper in `@libo11y/workers` paired with `go/o11yrum` trusted-edge mode |
| Go gateway index maps & trusted-edge | Go stdlib `encoding/json`, `crypto/subtle`, `crypto/sha256`, `net/netip`, `net/http` | Existing `go/o11yrum/internal/sourcemap` VLQ decoder, `proxyTrust`, `ServeMux`, and `s3store` reused | Add index-map `sections` parsing + canonical flat v3 encoder (preserving `file`/`debugId`) and optional dedicated-listener trusted-edge wrapper |

## Three binding invariants

Every PR and test plan enforces these three invariants:

1. **One gated carrier per hop.**
   - *HTTP RPC (client -> Worker)*: W3C HTTP headers (or the configured `telemetry.propagator.fields()`)
     injected by `@libo11y/effect`'s `FetchHttpClient.Fetch` shim using `telemetry.propagator`,
     gated by `!sdkDisabled && gate.recording() && !killed && !isIgnored(url) && shouldPropagate(url)`.
     On any blocked request (and before injection), the shim explicitly strips every header in
     `propagator.fields()` (falling back to `["traceparent", "tracestate", "baggage"]` while dark)
     so pre-existing headers never leak. Effect's `b3` is never emitted
     (`HttpClient.TracerPropagationEnabled = false`). On non-browser runtimes (Node, Bun, Workers),
     redirects are followed hop-by-hop (`redirect: "manual"` / `HttpClient.followRedirects`, max 20
     hops, guarding non-replayable `ReadableStream` bodies) re-evaluating the destination gate and
     stripping all `propagator.fields()` on unapproved/ignored hops; on browser Effect RPC
     (`rpcProtocolHttpLayer`), `redirect: "error"` is enabled by default (overridable) so neither
     cross-origin redirects nor same-origin redirects to ignored URLs can carry trace headers past
     the gate; on generic browser `httpClientLayer` (non-RPC), `redirect: "follow"` is preserved
     with opt-in `redirect: "error"`, and both the browser `redirect: "follow"` residual and bare
     React Native's `whatwg-fetch`/XHR redirect residual are documented in `docs/DESIGN.md` and
     `docs/PARITY.md`. The HTTP RPC request body has `traceId`, `spanId`, and `sampled` stripped
     before serialization at the `RpcSerialization` encode boundary (unbatched HTTP RPC produces
     direct parent ancestry `RPC -> HttpClient -> Worker`; batched HTTP RPC produces linked
     ancestry `RPC <- RpcClient.batch -> HttpClient -> Worker`). RUM's global fetch patch (and on
     bare React Native, the underlying XHR patch via `untracedFetch`'s `depth` guard) never runs on
     Effect requests, adding neither a span nor a header.
   - *WebSocket RPC (client -> `ChannelObject`)*: Effect's socket RPC body envelope
     (`traceId`, `spanId`, `sampled`) is the sole carrier (no per-frame HTTP headers exist).
     `webSocketConstructorLayer(telemetryOrRef)` (and `gateWebSocketConstructor`) wraps
     `Socket.WebSocketConstructor` and intercepts `ws.send(data)` synchronously AFTER Effect's
     `latch.whenOpen` resumes, reading the dialed `ws:`/`wss:` URL directly from the constructor.
     Whenever the gate is closed (before setup, pending consent, revoked while opening/reconnecting,
     killed/safe mode, or unapproved/ignored destination), it strips `traceId`, `spanId`, and
     `sampled` from JSON and NDJSON RPC frames (for binary serializations, use `gateSocketRpcProtocol`
     before binary encoding) right before wire transmission. `gateSocketRpcProtocol` remains
     available for callers assembling custom `RpcClient.layerProtocolSocket` transports.
   - *Verification*: Inspect BOTH HTTP headers (including custom `propagators` fields and
     pre-existing header stripping) AND decoded HTTP/WS request bodies across the full consent and
     destination matrix (before setup, pending consent, granted, revoked (including revoking
     consent while a WebSocket frame is queued awaiting socket open), remote kill switch / safe
     mode, unapproved origin, `https:` origin approving `wss:` socket, `https:` origin rejecting
     `ws:` socket; plus cross-origin `307` stripping on Node/Bun/Workers and default
     `redirect: "error"` on browser `rpcProtocolHttpLayer`).
2. **Context comes from the originating operation.**
   - When `ChannelObject` or `WorkspaceObject` writes an outbox row inside its SQLite transaction,
     it runs `checkEventFits` on the bare event first, then captures `Carrier` from the active
     originating RPC span (`captureContext`) and attaches `_o11y` via `attachQueueCarrier(..., { maxBytes: QUEUE_EVENT_MAX_BYTES })`.
   - When `drainOutbox` runs in an alarm, the alarm span (`traceAlarm` / `withAlarmSpan`) extracts
     all `_o11y` carriers from the drained rows and attaches deduplicated span links back to the
     originating operations, while forwarding the stored row JSON (still carrying the originating
     `_o11y`) to `ProjectionQueue`.
   - When `ProjectionQueue` consumes a batch, its `CONSUMER` span (`process projection`) links to
     every valid originating `_o11y` carrier in the batch. Each decoded event carries its optional
     `originCarrier?: Carrier` alongside derived jobs through decoding, deduplication (merging
     duplicate push jobs keeps the first valid `originCarrier`), and enqueue into `MentionFanOutQueue`
     and `PushQueue` (and likewise from `MentionFanOutQueue` into `PushQueue`).
   - **Never substitute the consumer span for a missing origin**: if an inbound message had no
     `_o11y` carrier (pre-deploy message, or carrier omitted for size), derived jobs stay without
     an `_o11y` carrier (`undefined`).
3. **Persisted and wire data stays rollback-readable.**
   - *Source maps*: `go/o11yrum` flattens uploaded Metro Source Map v3 index maps to canonical flat
     v3 JSON (no `"sections"` key, preserving `file` and `debugId`, respecting `MaxUploadBytes` and
     `5_000_000` segments) before `store.Put`. Deployed `v0.8.0` replicas during rolling update or
     rollback parse and symbolicate the stored map with zero errors.
   - *Outbox rows and queue messages*: `_o11y` is an optional string property on the JSON object.
     Teeming's `v0.8.0` revision decodes events via Effect `Schema.TaggedStruct` (which ignores
     unknown properties by default). Pre-deploy rows and messages without `_o11y` are processed
     cleanly by the new revision without links. Before adding `_o11y`, `attachQueueCarrier` checks
     UTF-8 byte length against the per-message limit (`DEFAULT_QUEUE_MESSAGE_MAX_BYTES = 120_000`
     below Cloudflare's 128,000-byte message cap; Teeming passes `QUEUE_EVENT_MAX_BYTES`), and
     `batchQueueMessages` enforces both count and aggregate batch UTF-8 byte limits
     (`DEFAULT_QUEUE_BATCH_MAX_BYTES = 200_000` below Cloudflare's 256,000-byte batch cap) on ALL
     final encoded messages (including `enqueueFanOut` and `enqueuePush` in Teeming `Api.ts`),
     omitting `_o11y` whenever it would push a message or batch over the limit rather than rejecting
     or dead-lettering the event.

## Idiom choices and sources

- **Core & plain TS (`@libo11y/core`, `@libo11y/server`, `@libo11y/web`)**: plain functions and
  option objects, returned handles with idempotent `shutdown()`/`forceFlush()`, ESM with
  `sideEffects: false`, no global mutation outside `setup()`, classes only for `O11yError` and
  stateful OTel SDK subclasses (`FlushMetricReader`, `ExemplarStore`). Source: `ts/README.md`,
  `docs/CONVENTIONS.md`.
- **Cloudflare Workers (`@libo11y/workers`)**: `ExportedHandler` and `DurableObject` shapes, `env`
  bindings instead of `process.env`, `ctx.waitUntil` via `scheduleFlush`, `Fetcher` bindings, no
  cross-invocation timers, composable primitives usable without wrapping `ExportedHandler`. Source:
  Cloudflare Workers runtime docs & `ts/packages/workers/README.md`.
- **Effect 4 (`@libo11y/effect`)**: `Layer`s and `Context.Service`/`Context.Reference`, `Scope` for
  lifecycle, Effect `Tracer`/`Logger`/`Metric` as the user-facing API, combinators preserving
  `Effect` and `Stream` types, never Promise-shaped APIs inside Effect programs. Source: Effect 4.2
  (`effect/src/rpc`, `effect/src/http`, `@effect/opentelemetry`) & `ts/packages/effect/README.md`.
- **React & Expo (`@libo11y/rum-expo-router/universal`)**: providers, hooks, error boundaries, no
  per-render side effects; published packages select platforms via `package.json` `exports`
  conditions (`browser`, `react-native`, `default`) pointing at plain `.ts` module names
  (`universal-web.ts`, `universal-native.ts`, using `React.createElement`), never `.web.ts`/`.native.ts`
  Metro magic extensions in published packages (which remain an app-only idiom in Teeming). Source:
  Node/Metro `exports` spec, existing `./expo` entries in `react-native` and `rum-react-native`.
- **Bun & Node (`@libo11y/server`)**: Web standards where sufficient; `node:http`/`node:https` +
  `node:zlib` kept in `server` with all five guarantees and mTLS/CA documented and tested on both
  Node 24 and Bun 1.3. Source: `ts/packages/server/src/otlp-transport.ts:9-24`.
- **Go (`go/o11yrum`)**: idiomatic Go (`context.Context`, config structs with strict YAML
  `KnownFields(true)`, `net/netip`, `crypto/subtle`, `errors.Is`, table-driven tests, no panics).
  Source: `docs/CONVENTIONS.md`, `go/o11yrum/*.go`.

## Detailed subsystem designs

### S1. Shared OTLP transport policy (`@libo11y/core/internal`) and thin runtime senders

Before moving any code, add characterization tests capturing the exact released `0.7.0`/`0.8.0`
behavior of `@libo11y/server`, `@libo11y/web`, `@libo11y/webext`, `@libo11y/react-native`, and
`@libo11y/workers` transports.

**Shared modules in `ts/packages/core/src/internal/` (re-exported via `@libo11y/core/internal`):**

1. `otlp-env.ts`:
   - `parseOtlpHeaders(raw: string | undefined): Record<string, string>`: W3C/OTLP comma-separated
     `k=v` parser with percent-decoding, trimming, and malformed-pair skipping.
   - `resolveOtlpSignalConfig(signal, options, env, profile)`: single precedence implementation:
     `options.<signal>` > `options.shared` > `env.OTEL_EXPORTER_OTLP_<SIG>_*` >
     `env.OTEL_EXPORTER_OTLP_*` > `profile.defaults`.
   - Handles endpoint joining (`/v1/traces`, `/v1/metrics`, `/v1/logs`), trimming (fixing
     `core/src/config.ts:228`'s untrimmed blank check), `urlMode` (`"standard"` with invalid-env-URL
     warn-and-fallback | `"resolve-relative"` | `"require-absolute"`), header merging (shared ->
     signal -> code options), compression (`"gzip"` | `"none"`), timeout (`timeoutParseMode`:
     `"upstream-number"` for `server` preserving finite positive floats such as `1000.5` matching
     released `0.7.0`/`0.8.0`, vs `"strict-uint"` for `workers`/`web`/`rn`), protocol
     (`"http/protobuf"` | `"http/json"`), and `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`
     (`"cumulative"` | `"delta"` | `"lowmemory"`).
   - Skips `env` completely when `hermetic === true`.
   - **Explicit compatibility profiles (`profile.envKeys`)**:
     - `server`: `envKeys: "full"`, `defaultEndpoint: "http://localhost:4318"`,
       `defaultCompression: "none"`, `defaultProtocol: "http/protobuf"`, `urlMode: "standard"` (and
       `server/src/exporters.ts` keeps `convertLegacyHttpOptions` for mTLS/CA `agentFactory`).
     - `workers`: `envKeys: "full"`, same defaults as `server`, reading from Worker `env` bindings.
     - `web`: `envKeys: options.envTransportOptions ? "full" : "endpoint-and-protocol"` (default
       preserves exact `0.7.0`/`0.8.0` behavior: reads only endpoint and protocol from `options.env`
       so existing configs never gain unexpected CORS-preflight headers, lose `sendBeacon`, or
       change compression/timeout; wider env support is opt-in and both paths are tested),
       `defaultEndpoint: undefined` (missing endpoint disables signal), `defaultCompression: "gzip"`,
       `defaultProtocol: "http/json"`, `urlMode: "resolve-relative"`.
     - `react-native`: same compatibility profile as `web`, with `urlMode: "require-absolute"`
       (throwing `O11yError("INVALID_OPTION")` on relative or non-`http:`/`https:` URLs).
2. `otlp-retry.ts`:
   - `MAX_TIMER_MILLIS = 2 ** 31 - 1` and `clampTimerMillis(ms)`.
   - `parseRetryAfter(headerValue, now, mode: "strict-rfc9110" | "upstream-lenient")`:
     - `"strict-rfc9110"` (web, RN, workers): unsigned integer delta-seconds (`^\d+$`, safe integer)
       or strict RFC 9110 HTTP-date (past date -> `0`; missing/negative/malformed -> `undefined`).
     - `"upstream-lenient"` (server `0.7.0`/`0.8.0` compatibility, matching
       `otlp-transport.ts:152-159`): integer `<= 0` -> `-1`, unparseable/past date -> `0`.
   - `classifyHttpStatus(status, retryAfterHeader, policy, now)`: parameterized by
     `retryableStatuses` (`[429, 502, 503, 504]` for server/workers; `[408, 429, 502, 503, 504]`
     for web/RN) and `retryAfterStatuses` (`"all-retryable"` for server/workers; `[429, 503]` for
     web/RN).
   - `computeBackoff(attempt, policy, random)` & `nextRetryDelay(...)`:
     - `server` profile: `maxRetries: 5` (up to 6 total sends = 1 initial + 5 retries, matching
       `otlp-transport.ts:183`), `timeoutMode: "pre-wait-remaining"` (next attempt receives remaining
       time computed before backoff wait, matching `otlp-transport.ts:189-208`), equal jitter
       `1000 ms * 1.5^(n-1) +/- 20%` capped at `5000 ms`, `retryAfterMode: "override"`.
     - `web`/`rn` profile: full jitter `random() * min(300_000, 1000 * 2^(n-1))`,
       `retryAfterMode: "floor"` (`max(min(retryAfter, 3_600_000), backoff)`).
     - `workers` profile: `maxRetries: 2` (up to 3 total sends), `timeoutMode: "shared-deadline"`,
       equal jitter `200 ms * 2^(n-1) +/- 20%` capped at `1000 ms`, `retryAfterMode: "override"`,
       total elapsed strictly bounded by `Math.min(exportTimeoutMillis, remainingFlushDeadlineMillis)`
       where `scheduleFlush` defaults to `5000 ms` (`DEFAULT_EXPORT_TIMEOUT_MILLIS = 5000` in
       `core/src/config.ts` and `workers/src/flush.ts`), failing fast whenever the computed wait or
       `Retry-After` would exceed remaining deadline.
3. `otlp-response.ts`:
   - `inspectPartialSuccess(signal, status, data, serializer)`: deserializes bounded response body
     via `serializer.deserializeResponse(data)` and logs/reports partial-success rejections via
     `diag.warn` without failing a 2xx export.
4. `otlp-compress.ts` & `abort.ts`:
   - `canGzip()` and `gzipBytes(body)` over Web `CompressionStream("gzip")` (shared by `web` and
     `workers`; `server` keeps `node:zlib.gzip`).
   - `combineAbortSignals(signals)` and `timeoutSignal(ms)` with manual `AbortController` fallback
     (no `DOMException` dependency for bare React Native).

**Thin runtime senders (single OTLP resolver consumed everywhere):**

- **`@libo11y/server/src/exporters.ts` & `otlp-transport.ts`**: `exporters.ts` calls
  `@libo11y/core/internal`'s `resolveOtlpSignalConfig(signal, {}, env, SERVER_PROFILE)` as the SOLE
  owner of `url`, `headers`, `compression`, `timeoutMillis`, `protocol`, and
  `temporalityPreference` (with `timeoutParseMode: "upstream-number"` and invalid-env-URL fallback
  preserving exact `0.7.0`/`0.8.0` server behavior). Upstream `convertLegacyHttpOptions({}, signal, path, {})`
  is called ONLY to obtain its Node TLS/mTLS `agentFactory` (`OTEL_EXPORTER_OTLP_*_CERTIFICATE` /
  `CLIENT_*`); `exporters.ts` constructs `HttpTransportParameters` directly from
  `resolveOtlpSignalConfig`'s output (`url`, `headers: async () => ({ ...resolved.headers, "Content-Type": contentType })`,
  `compression`, `timeoutMillis`, `userAgent`, `concurrencyLimit`) plus `agentFactory`, and passes
  `resolved.temporalityPreference` explicitly to `OTLPMetricExporterBase` (`super(otlp.delegate, { temporalityPreference })`),
  so upstream never merges ambient env headers underneath or reads `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`
  independently.
  `otlp-transport.ts` retains `node:http`/`node:https` request lifecycle, the five documented
  guarantees (lines 9-24), `node:zlib.gzip`, and `agentFactory` mTLS/CA on Node and Bun, delegating
  status classification, `Retry-After`, backoff/jitter, and timer clamping to `@libo11y/core/internal`
  using the `server` compatibility profile. Keeps `otlp-upstream.test.ts` pins intact.
- **`@libo11y/web/src/transport/` & `@libo11y/rum/src/core-setup.ts`**: `web` retains
  `pristineFetch`, `pristineSendBeacon`, `keepalive` 64 KiB budget, `"unload"` mode (uncompressed +
  recursive batch halving, skipping 2xx body reads), `isOnline`, `PersistentQueue`
  (IndexedDB/memory), and `RecordingGate`, delegating retry, `Retry-After`, backoff, gzip,
  endpoint/env resolution, and timeout helpers to `@libo11y/core/internal` using the `web`
  compatibility profile (keeping 2xx `partialSuccess` inspection bounded and within
  `ts/size-budget.json`, or skipping body reads on unload/`sendBeacon`). `rum/src/core-setup.ts`
  removes its duplicate `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` / `OTEL_EXPORTER_OTLP_PROTOCOL`
  resolution (`lines 293-308`) and consumes `@libo11y/core/internal`'s resolved protocol, keeping
  only RUM's JSON-only validation (`UNSUPPORTED_PROTOCOL`). Verified against `ts/size-budget.json`
  and `scripts/ts-browser-bundle-check.sh` (plus `@libo11y/webext` smoke tests).
- **`@libo11y/workers/src/exporters.ts`**: uses `@libo11y/core/internal` with the `workers` profile
  (bounded retry, gzip, partial-success inspection, env resolution). Keeps only the thin `fetch` /
  Workers VPC binding sender racing `send(request)` against an `AbortController` timer.

### S2. Edge layering (`@libo11y/core/edge`)

- Move `serve.ts`, `fetch.ts`, `http-common.ts`, `glob.ts`, and `otlp-proto-metrics.ts` from
  `ts/packages/server/src/` into `ts/packages/core/src/edge/`, exposed at `@libo11y/core/edge`.
- Keep `SCOPE = "@libo11y/server"` and lockstep `VERSION` on `instrumentServe` and `instrumentFetch`
  so wire telemetry is identical across the move.
- Place single-owner Workers/DO/alarm/scheduled/queue span-spec builders and the queue carrier codec
  in `ts/packages/core/src/edge/workers-conventions.ts`, exported from `@libo11y/core/edge`:
  - `durableObjectSpanSpec(className, method, kind: SpanKind.SERVER | SpanKind.CLIENT)`:
    name `${className}/${method}`, kind, attributes `{ "rpc.system.name": "cloudflare_durable_object", "rpc.method": "${className}/${method}", [ATTR_DURABLE_OBJECT_CLASS]: className }`.
  - `durableObjectEnrichAttributes(className)`: `{ [ATTR_DURABLE_OBJECT_CLASS]: className }`.
  - `alarmSpanSpec(className, callbackName)`:
    name `${className} alarm ${callbackName}`, **`SpanKind.SERVER`** (timer-triggered invocation
    root, uniform with `scheduledSpanSpec`), attributes `{ [ATTR_DURABLE_OBJECT_CLASS]: className, "faas.trigger": "timer" }`.
  - `scheduledSpanSpec(cron, options?: { job?: string; scheduledTime?: number })`:
    name `scheduled ${options?.job ?? cron}`, **`SpanKind.SERVER`** (uniform across `instrument()`,
    standalone Workers, and Effect!), attributes `{ "faas.trigger": "timer", "faas.cron": cron }`
    plus valid ISO `faas.time` when `scheduledTime` is provided.
  - `queueBatchSpanSpec(queue, messageCount?)`:
    name `process ${queue}`, `SpanKind.CONSUMER`, attributes `{ "messaging.system": "cloudflare_queues", "messaging.operation.type": "process", "messaging.operation.name": "process", "messaging.destination.name": queue, "faas.trigger": "pubsub" }`
    plus `messaging.batch.message_count` when known.
  - `DEFAULT_CARRIER_FIELD = "_o11y"`, `DEFAULT_QUEUE_MESSAGE_MAX_BYTES = 120_000` (headroom below
    Cloudflare Queues' 128,000-byte per-message limit), `DEFAULT_QUEUE_BATCH_MAX_BYTES = 200_000`
    (headroom below Cloudflare Queues' 256,000-byte aggregate batch limit),
    `attachQueueCarrier(payload, carrier, { field?, maxBytes? })` (omits field rather than exceeding
    `maxBytes`), `extractQueueCarrier(body, { field? })`, and
    `batchQueueMessages(items, { maxMessages?, maxBytes? })` (splits final encoded JSON messages by
    both count and aggregate UTF-8 bytes so carrier-bearing batches never exceed Cloudflare's 256 KB
    batch limit).
- `ts/packages/server/src/edge.ts` becomes a pure compatibility re-export of `@libo11y/core/edge`'s
  HTTP and protobuf exports, keeping `api/server-edge.api.md` 100% compatible with `0.7.0` and
  `0.8.0`.
- `ts/packages/workers/package.json` removes `@libo11y/server` from `dependencies` and imports
  directly from `@libo11y/core/edge`.
- Boundary tests prove `@libo11y/core/edge` imports zero Node builtins / `process` globals, and
  browser bundles (`@libo11y/web`, `@libo11y/webext`, `@libo11y/rum`) never pull `@libo11y/core/edge`.

### S3. Detached context (`@libo11y/core`) and Workers (`@libo11y/workers`)

**Detached context in `ts/packages/core/src/detached.ts` (root export, matching `go/detached.go`):**

- `MAX_CARRIER_BYTES = 32_768`.
- `interface Carrier { readonly traceparent: string; readonly tracestate?: string; readonly baggage?: string }`
  plus `isZeroCarrier(c)` and `carrierSpanContext(c)`.
- `captureContext(telemetry?: Telemetry, ctx = context.active()): Carrier`:
  1. Reads `sc = trace.getSpanContext(ctx)`. Returns zero carrier if `!sc || !isSpanContextValid(sc)`
     or if `telemetry` is inert/disabled.
  2. Injects `traceparent` and `tracestate` via `W3CTraceContextPropagator` directly from `sc`
     (independent of `telemetry.propagator`, matching `go/detached.go:88-93`).
  3. Injects `ctx` through `telemetry.propagator` (or global propagator when `telemetry` omitted)
     solely to read the egress-filtered `baggage` string (matching `go/detached.go:77-79`).
  4. Encodes with Go-identical `url.Values.Encode()` escaping (sorted keys `baggage`, `traceparent`,
     `tracestate`; exact RFC 3986 / Go `QueryEscape` byte table rather than JS `URLSearchParams`).
     If UTF-8 length exceeds `32_768` bytes, drops `tracestate`; if still over `32_768`, drops
     `baggage`.
- `parseCarrier(text: string | null | undefined): Carrier | undefined`:
  - Empty/nullish -> zero carrier; `> 32_768` bytes, malformed query string, or invalid `traceparent`
    -> `undefined` (and `parseCarrierStrict` throws typed `O11yError`).
  - Filters invalid W3C baggage members, stops at 64 members / 8192 bytes, and drops baggage over
    8192 bytes whole while preserving valid `traceparent` and `tracestate` (`go/detached.go:248-275`),
    then rebuilds the `Carrier` through `newCarrier` so `traceparent` and `tracestate` are
    re-canonicalized and bounded to 32 KiB (`go/detached.go:169`).
- `startLinkedSpan(telemetry, carrier, name, options?)` & `linksFromCarriers(carriers)`:
  - `startLinkedSpan`: takes caller `ctx` (default `context.active()`), strips only the active span
    via `trace.deleteSpan(ctx)` (preserving caller's ambient baggage!), merges parsed carrier
    baggage into caller baggage (carrier keys overwrite matching caller keys, matching
    `go/detached.go:277-301`), and starts a new root span linked to `carrierSpanContext(carrier)`
    (or unlinked root span for zero carrier).
  - `linksFromCarriers(carriers)`: extracts valid `SpanContext`s from a batch of carriers,
    deduplicating by `${traceId}:${spanId}` in first-seen order.
- Shared conformance vectors: add `TestVectorsDetachedCarrier` to `go/vectors_internal_test.go`,
  generating `conformance/vectors/detached-carrier.json` covering valid/zero carriers, punctuation
  escaping (`~`, `!`, `'`, `(`, `)`, `*`, `=`, `,`), 32 KiB truncation order, and malformed/over-limit
  baggage filtering; verified by Go and TypeScript unit tests.

**Short-lived isolate metrics cadence (`FlushMetricReader` in `@libo11y/workers`):**

Design analysis (predictions to be verified by measurements in implementation tests and staging
rollout checks):

| Strategy | Predicted points lost on controlled eviction (healthy collector) | Predicted `/v1/metrics` POSTs per read-only event (Teeming Effect/DO) | Predicted `/v1/metrics` POSTs per write event (Teeming Effect/DO) | Predicted `/v1/metrics` POSTs per read-only `fetch` (`instrument()` Worker) |
|---|---|---|---|---|
| `interval = 0` (v0.8.0, no dirty check) | 0 | **1 (redundant)** after first metric ever recorded | 1 | 1 |
| `interval = 15_000` (v0.8.0 default) | **Up to 15 s of points lost** | 0 (1 every 15 s) | 0 (within 15 s window) | 0 (1 every 15 s) |
| **Snapshot-diffing `setup()` default (`interval = 0`)** | **0** | **0** | **1** | 1 if `instrumentServe` used directly without interval |
| **Snapshot-diffing `instrument()` default (`15_000` for `fetch`; `{ forceMetrics: true }` on `queue`/`scheduled`)** | **0** for `queue`/`scheduled`; up to 15 s batched for `fetch` RED metric (overridable) | N/A | N/A | **0** (at most 1 every 15 s under active traffic; 0 when idle) |

Single-owner snapshot-diffing algorithm inside `FlushMetricReader` (zero second `MeterProvider`
wrapper; automatically covers sync instruments, observables, global `metrics.getMeter()`, and
`ViolationRecorder`):

- State: `lastExportedKey: string | undefined`, `latestDispatchedKey: string | undefined`,
  `lastSuccessSeq = 0`, `nextSeq = 0`, `inFlightCount = 0`, `last: number | undefined`.
- Module-internal `forceMetricsStorage = new AsyncLocalStorage<boolean>()` (over `node:async_hooks`,
  already imported by `WorkersContextManager`). `scheduleFlush(ctx, telemetry, options?: WorkersFlushOptions)`
  runs `telemetry.forceFlush(options)` inside `forceMetricsStorage.run(true, () => ...)` when
  `options?.forceMetrics === true`. `@libo11y/core`'s `LifecycleOptions` and upstream
  `MetricReader.forceFlush()` remain untouched, `ExportWatch`/`SignalReport` tracking stays intact,
  and concurrent `fetch` and `queue`/`scheduled` flushes on the same isolate never race.
- `hasDeltaPoints(resourceMetrics)`: returns `true` if any `MetricData` has
  `aggregationTemporality === AggregationTemporality.DELTA` and `dataPoints.length > 0`.
- `fingerprint(resourceMetrics)`: deterministic canonical string of every `CUMULATIVE` scope,
  instrument name/type/unit, and sorted data-point attributes + numeric values/count/sum/bucket
  counts, PLUS any eligible pending exemplar state from core's `ExemplarStore` (so recording the
  same gauge value under a second sampled span still exports the new exemplar instead of skipping).
- `onForceFlush()`:
  1. `const forced = forceMetricsStorage.getStore() === true;`
  2. If `!forced && !this.due()`, return immediately (note: under a throttled `fetch` handler with
     `metricsFlushIntervalMillis > 0`, returning before `collect()` means `DELTA` snapshots,
     observables, and time-varying gauges also follow the configured batching window and are only
     collected once per eligible flush, or once per event when `metricsFlushIntervalMillis: 0` or
     on a forced `queue`/`scheduled` flush; changing cumulative observables export when their
     values differ, while unchanged cumulative observables are suppressed).
  3. `const { resourceMetrics } = await this.collect({ timeoutMillis })`. If
     `resourceMetrics.scopeMetrics.length === 0`, return immediately.
  4. `const hasDelta = hasDeltaPoints(resourceMetrics);`
     - If `hasDelta` is `true` (`delta` or `lowmemory` temporality with data points): **always
       export** (never suppress via `lastExportedKey` or `latestDispatchedKey`, because `collect()`
       has already drained the delta accumulators; document that a failed DELTA export cannot be
       re-collected and is reported as dropped via `ExportWatch` / `SignalReport`).
     - If `hasDelta` is `false` (all `CUMULATIVE`): compute `const key = fingerprint(resourceMetrics)`.
       Skip ONLY if:
       - `this.inFlightCount === 0 && key === this.lastExportedKey` (no export in flight and
         identical to last confirmed export), OR
       - `this.inFlightCount > 0 && key === this.latestDispatchedKey` (an export is in flight and
         identical to the most recently dispatched snapshot).
       This prevents read-only stampedes while guaranteeing an intervening state change such as
       `1 -> 2 -> 1` while `2` is still in flight ALWAYS dispatches `1` (because `1 !== "2"`).
  5. Synchronously before awaiting export (preserving workerd's invocation-local I/O ownership):
     `const seq = ++this.nextSeq; if (!hasDelta) { this.inFlightCount += 1; this.latestDispatchedKey = key; } this.last = this.now();`
  6. Await `exportOnce(this.exporter, resourceMetrics)` in `try / finally`:
     - In `finally`: `if (!hasDelta) this.inFlightCount -= 1;`
     - If `!hasDelta && result.code === ExportResultCode.SUCCESS && seq > this.lastSuccessSeq`:
       `this.lastSuccessSeq = seq; this.lastExportedKey = key;` (advances ONLY to the snapshot
       collected for this export, never clearing measurements recorded after `collect()`, and never
       letting an older out-of-order completion overwrite a newer one; cumulative failures leave
       `lastExportedKey` unchanged so once `inFlightCount === 0` the next flush retries!).
- `setup()` defaults `metricsFlushIntervalMillis` to `0` (flush-on-change).
- `instrument(handler, options)` defaults `metricsFlushIntervalMillis` to `15_000` when wrapping
  `fetch` with `instrumentServe` and `options.metricsFlushIntervalMillis` is unset, while `queue`
  and `scheduled` flushes call `scheduleFlush(ctx, telemetry, { ...opts.flush, forceMetrics: true })`
  (routed through `forceMetricsStorage`) so mixed Workers never lose queue/cron counts to the
  `fetch` throttle. Explicit `metricsFlushIntervalMillis` always overrides.
- **Collector recommendation (design doc only; no SDK span-to-metric code):** for Workers that
  want HTTP RED metrics without per-isolate cumulative series or eviction resets, derive RED
  metrics from exported server spans in the collector/backend (e.g. Tempo's `span_metrics`
  generator or OTel Collector `spanmetrics` connector, already active in `ainslies` for
  `teeming-api`). Do not add any span-to-metric code to any package and do not alter Teeming's
  existing domain metrics.

**Thin Workers execution primitives (`@libo11y/workers`, delegating span specs & queue codec to
`@libo11y/core/edge`):**

- `instrument(handler, options)`: add `serve?: ServeOptions | false` (when `serve: false`, `fetch`
  is not wrapped in `instrumentServe`, making Effect `HttpRouter` first-class). Update `queue`
  wrapper to extract `_o11y` carriers via `extractQueueCarrier` and attach deduplicated `SpanLink`s
  via `linksFromCarriers`.
- Standalone composable helpers (all calling `@libo11y/core/edge` specs):
  `enrichDurableObjectSpan(span, className)`, `traceDurableObjectMethod`, `traceDurableObjectMethods`,
  `traceDurableObjectCall`, `traceDurableObjectStub`, `traceAlarm`, `traceScheduled` (`SpanKind.SERVER`),
  `traceQueueBatch`. Re-export `DEFAULT_CARRIER_FIELD`, `attachQueueCarrier`, `extractQueueCarrier`
  from `@libo11y/core/edge` for convenience.

**Authenticated RUM proxy helper (`ts/packages/workers/src/rum-proxy.ts`):**

- `isRumProxyPath(pathname, prefix = "/_o11y"): boolean`
- `buildRumUpstreamRequest(request, options: RumProxyOptions): Request`:
  - Strips `authorization` (except `POST` to `${prefix}/v1/sourcemaps` and `${prefix}/v1/dsyms`),
    `cookie`, `host`, `forwarded`, `x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`,
    `x-real-ip`, `true-client-ip`, ALL `cf-*` headers (including inbound `cf-ipcountry`!), and
    unconditionally strips any inbound copy of `trustedEdge.header` (default `"x-o11y-edge-secret"`).
  - Rebuilds `x-forwarded-for` strictly from `cf-connecting-ip` (when present).
  - **Authenticated country header**:
    - When `options.trustedEdge` is configured (`{ secret: string; header?: string }`, non-blank
      secret): reads Cloudflare's platform-populated `(request as { cf?: { country?: unknown } }).cf?.country`,
      validates 2-letter ASCII country code excluding `XX`/`T1`, sets `cf-ipcountry` strictly from
      `request.cf.country` (never copying client-supplied `cf-ipcountry`), and sets the configured
      hop-credential header.
    - When `options.trustedEdge` is omitted (legacy non-enforcing `:8080` ingress / rollback):
      sends no hop-credential header; uses `request.cf.country` if present, else forwards
      `cf-ipcountry` as today so non-enforcing behavior is preserved.
  - Preserves method, pathname + search, `redirect: "manual"`, and streamed body (`duplex: "half"`).
- `proxyRum(request, options)` & `createRumProxy(options)`: returns `404` when `options.fetch` is
  undefined (dev mode), forwards via `options.fetch`, and logs a warning + returns `502` on
  transport error.

### S4. Effect 4 integration (`@libo11y/effect`)

`@libo11y/effect` depends only on `@libo11y/core` (importing `@libo11y/core`, `@libo11y/core/edge`,
and `@libo11y/core/internal`; peer deps `effect ^4.2.0`, `@effect/opentelemetry ^4.2.0`,
`@opentelemetry/api`).

**1. Shared propagation metadata hook (`@libo11y/core/internal`):**

- Define `PROPAGATION_SYMBOL = Symbol.for("libo11y.propagation")` and `PropagationConfig`:
  ```ts
  export interface PropagationConfig {
    readonly runtime: "browser" | "react-native" | "server";
    readonly isRecording: () => boolean;
    readonly shouldPropagate: (url: URL) => boolean;
    readonly isIgnored: (url: URL) => boolean;
    readonly fetch?: typeof globalThis.fetch;
  }
  ```
- `@libo11y/web`, `@libo11y/react-native`, and `@libo11y/rum` attach `PropagationConfig` onto their
  returned `Telemetry` handle:
  - `isRecording`: `!sdkDisabled && gate.recording() && !killed` (also applied to RUM's own fetch/XHR
    propagation in `rum/src/core-setup.ts`, recorded in `ts/CHANGELOG.md` as an invariant-1 fix).
  - `shouldPropagate(url)`: updated in `@libo11y/web/portable` to map `wss://host[:port]` ->
    `https://host[:port]` and `ws://host[:port]` -> `http://host[:port]` (never downgrading
    `https:` to `ws:`, while also matching explicit `ws:`/`wss:` allowlist entries).
  - `isIgnored(url)`: uses `isIgnored(url, ignoreUrls)` (includes all OTLP endpoints).
  - `fetch`: `pristineFetch` on web; `untracedFetch` (running raw `fetch` inside
    `installNetworkInstrumentation`'s `depth++ / finally { depth-- }` guard!) on React Native, so
    bare RN's `whatwg-fetch` over `XMLHttpRequest` NEVER emits duplicate XHR spans!

**2. Effect client single-carrier propagation (`ts/packages/effect/src/client.ts`):**

- `createTelemetryRef(initial?: Telemetry)`: mutable live ref (`get()`, `set(t)`) for lazy
  post-first-paint web setup.
- `clientLayer(telemetryOrRef, options?)`: uses `OtelTracer.layerWithoutOtelTracer` with a dynamic
  delegating `Otel.Tracer` (reading `ref.get()?.tracerProvider` per span, no-op when dark) plus
  dynamic logger and metrics forwarding so module-level Effect runtimes activate seamlessly once
  telemetry loads.
- `httpClientLayer(telemetryOrRef, options?)`:
  - Wraps `FetchHttpClient.layer` with `HttpClient.TracerPropagationEnabled = false` (keeping Effect's
    `SpanKind.CLIENT` HTTP span while suppressing Effect's `b3` and ungated `traceparent`).
  - Provides `FetchHttpClient.Fetch` calling the handle's `PropagationConfig.fetch` (`pristineFetch`
    on web, `untracedFetch` on RN) so RUM's global fetch/XHR patches never create duplicate spans or
    headers.
  - Inside `Fetch` (where `OtelTracer` has activated the Effect HTTP client span in
    `Otel.context.active()`):
    1. Determine the active carrier header names from the union of `telemetry?.propagator.fields()`
       and caller-configured `options.propagatorFields` (falling back to
       `["traceparent", "tracestate", "baggage"]` when dark/unloaded), so custom propagator header
       names are stripped even before lazy telemetry finishes loading or in safe mode.
    2. Always strip every header in that set from a cloned `Headers` object first (preventing any
       pre-existing propagation headers on the request from leaking when blocked or stale).
    3. Check `propagation.isRecording() && !propagation.isIgnored(url) && propagation.shouldPropagate(url)`.
       Only if allowed, inject headers via
       `telemetry.propagator.inject(Otel.context.active(), headers, HEADERS_SETTER)`.
    4. **Runtime-explicit redirect handling** (keyed on `propagation.runtime`, never
       `typeof window !== "undefined"` which also matches React Native):
       - *Non-browser runtimes (`"server"`, i.e. Node, Bun, Workers)*: when trace headers were
         injected and caller redirect mode is `"follow"` (default), handle redirects hop-by-hop
         (`redirect: "manual"`, max 20 hops, guarding non-replayable `ReadableStream` bodies on
         `307`/`308` or reusing Effect's `HttpClient.followRedirects`): on `301`/`302`/`303`/`307`/`308`
         with `Location`, resolve the next URL, strip all `propagator.fields()` headers (plus
         `authorization`/`cookie` on cross-origin hops per Fetch spec, and method/body adjustment
         on `303` or `POST`->`301`/`302`), and re-inject only if
         `isRecording() && !isIgnored(nextUrl) && shouldPropagate(nextUrl)`.
       - *Browsers (`"browser"`)*:
         - Never override with `"manual"` (returns an unusable `opaqueredirect` status `0` response).
         - `rpcProtocolHttpLayer` defaults to `redirect: "error"` (overridable via
           `redirect: "follow"`), so Effect HTTP RPC POSTs never follow a redirect (neither
           cross-origin nor same-origin to an ignored URL) carrying trace headers past the gate.
         - Generic `httpClientLayer` keeps caller's `redirect` mode (`"follow"` by default so
           telemetry never breaks redirecting GETs) with opt-in `redirect: "error"`. Document the
           browser Fetch `redirect: "follow"` residual (a permissive-CORS target or same-origin
           redirect to an ignored URL can receive injected headers) in `docs/DESIGN.md` and
           `docs/PARITY.md`.
       - *Bare React Native (`"react-native"`)*: `whatwg-fetch` runs over `XMLHttpRequest` and
         ignores `redirect` mode (`"manual"` and `"error"` both have no effect in JS); record this
         residual explicitly in `docs/DESIGN.md`, `docs/PARITY.md`, and a tracked issue (matching
         `@libo11y/react-native` `0.7.0`/`0.8.0`).
- `stripHttpRpcSerialization(serializationLayer)` (plus `rpcProtocolHttpLayer` convenience, which
  combines `httpClientLayer({ redirect: "error" })` on browsers + `stripHttpRpcSerialization`):
  - Wraps `RpcSerialization.makeUnsafe()`'s `encode(value)` so any encoded `Request` (single or
    array batch) has `traceId`, `spanId`, and `sampled` omitted before wire serialization.
  - **Ancestry semantics**: unbatched HTTP RPC (used by all 4 Teeming RPC clients) produces the
    direct parent chain `RPC client span -> Effect HttpClient span -> Worker HTTP server span`.
    Batched HTTP RPC (`RpcClient.layerProtocolHttp({ batch })`, `RpcClient.ts:1013, 1069`) creates
    a root `"RpcClient.batch"` span linked to each individual RPC client span and executes the HTTP
    exchange under `"RpcClient.batch"`, so the Worker's HTTP server span descends from
    `"RpcClient.batch"` (linked to each RPC span) while still preserving the single-carrier
    invariant (no body trace fields). Callers requiring direct RPC-to-server parent ancestry use
    unbatched HTTP RPC.
- `webSocketConstructorLayer(telemetryOrRef, options?)` & `gateWebSocketConstructor(ctor, telemetryOrRef, options?)`
  (plus optional `gateSocketRpcProtocol` for custom protocol stacks):
  - Wraps `Socket.WebSocketConstructor` so each `WebSocketLike` returned by `ctor(url, protocols)`
    intercepts `ws.send(data)` **synchronously** right before wire transmission (after Effect's
    `latch.whenOpen` in `Socket.ts:1220-1255` resumes!).
  - Evaluates `propagation.isRecording() && !propagation.isIgnored(wsUrl) && propagation.shouldPropagate(wsUrl)`
    against the constructor's dialed `url` at the exact moment of `ws.send()`.
  - When blocked, strips `traceId`, `spanId`, and `sampled` from JSON (`RpcSerialization.layerJson`)
    and line-delimited NDJSON (`RpcSerialization.layerNdjson`) frames before forwarding to the real
    `ws.send()` (for non-text/binary serializations, documents that the JSON/NDJSON scrubber applies
    only to JSON/NDJSON frames and recommends `gateSocketRpcProtocol` before binary encoding).
  - Composes directly into Teeming's `apps/client/src/live/channelLink.ts:62` via `Effect.provide`
    (replacing `Socket.layerWebSocketConstructorGlobal`) without modifying
    `packages/api/src/channelConnection.ts`, while `channelLink.ts:66-72` `call(...)` provides
    `clientLayer(telemetryRef)` so WebSocket RPC client spans are created and exported.

**3. Server / Workers Effect combinators (`ts/packages/effect/src/workers.ts`, calling
`@libo11y/core/edge` span specs and queue codec):**

- `captureContext` (`Effect.Effect<Carrier>`): captures the active Effect fiber's propagated OTel
  span context + `Libo11yTelemetry` propagator-filtered baggage via `@libo11y/core`'s `captureContext`.
- `withLinkedContext(carrier, name, options?)`: runs an Effect inside a new root span linked to
  `carrier` (or array of carriers) with merged baggage via `@libo11y/core`.
- Thin Effect combinators delegating span names, kinds, and attributes to `@libo11y/core/edge`:
  - `traceDurableObjectMethods(className, methods)` (`durableObjectSpanSpec(..., SERVER)`)
  - `traceDurableObjectCall(className, method)` & `traceDurableObjectStub(className, stub)`
    (`durableObjectSpanSpec(..., CLIENT)`, preserving dual Effect/Stream return types)
  - `enrichDurableObjectRpc(className, handlers)` (`durableObjectEnrichAttributes(className)`,
    annotating the active Effect RPC server span without opening a duplicate span)
  - `withAlarmSpan(className, callback, links?)` (`alarmSpanSpec`)
  - `withCronSpan(cron, job?)` (`scheduledSpanSpec`, `SpanKind.SERVER`!)
  - `withQueueBatchSpan(queue, options?)` (`queueBatchSpanSpec` + `extractQueueCarrier` +
    `linksFromCarriers`, with optional `onBatchCount` callback so Teeming records
    `teeming.queue.batch.size`)
- **`sql.connect` parenting**: add `sql?: { parentConnectSpans?: boolean }` to `LayerOptions` in
  `layer(telemetry, options)`. When `true`, wraps the provided `Tracer.Tracer` to re-parent
  `options.name === "sql.connect" && options.root && Option.isNone(options.parent)` onto the active
  propagated fiber span (skipping `Tracer.DisablePropagation` spans) and provides
  `Statement.SpanPropagationEnabled = true`.

**4. Effect metrics & logger hardening (`ts/packages/effect/src/metrics.ts`, `logger.ts`):**

- Keep all Effect `MetricRegistry` internal access isolated in `ts/packages/effect/src/metrics.ts`.
- Prefer Effect's documented `Metric.snapshotUnsafe(context)` (`effect/src/Metric.ts:3961`) on the
  pull path for `Observable*` collection callbacks (supplying the active context to each getter
  instead of direct private `hooks.get(EMPTY)` calls where supported), and detect pull-only
  `Metric.registerUnsafe` registrations (`metadata.hooks.update === constVoid` or no-op function):
  - `Counter` (incremental) -> `meter.createObservableCounter`
  - `Counter` (non-incremental) -> `meter.createObservableUpDownCounter`
  - `Frequency` -> `meter.createObservableCounter` emitting per-key counts
  - `Gauge` -> existing `meter.createObservableGauge`
  - Document that `Histogram`/`Summary` registered via `registerUnsafe` have no OTel JS Observable
    counterpart and propose an upstream Effect `Metric` listener hook.
- Add `metrics-internals.test.ts` verifying the exact runtime contract of `Metric.MetricRegistry`
  and `Metric.registerUnsafe` so Effect upgrades fail loudly if internals change.
- Fix `logger.ts:140` to walk past `Tracer.DisablePropagation`-annotated spans when resolving the
  active span for log correlation (matching `OtelTracer.ts:673-678`).

### S5. Universal Expo entry (`@libo11y/rum-expo-router/universal`)

**Package manifest and tooling staging:**

- In `ts/packages/rum-expo-router/package.json`:
  - Add optional peer dependencies `@libo11y/rum-react: "workspace:*"` and
    `@libo11y/rum-react-native: "workspace:*"` (both marked `optional: true` in `peerDependenciesMeta`).
  - Add conditional subpath export using plain `.ts` filenames with `React.createElement` (matching
    `@libo11y/rum-react` and `@libo11y/rum-react-native`, avoiding `.web.ts`/`.native.ts` AND
    leaving `tsconfig.base.json` and `release.ts`'s `.ts` stale-output checks untouched), with
    `"browser"` ordered before `"react-native"` so Metro configs asserting both on web pick web:
    ```json
    "exports": {
      ".": "./src/index.ts",
      "./universal": {
        "types": "./src/universal.ts",
        "browser": "./src/universal-web.ts",
        "react-native": "./src/universal-native.ts",
        "default": "./src/universal-web.ts"
      }
    }
    ```
  - Both `universal-web.ts` and `universal-native.ts` verify exact type conformance to
    `universal.ts` via `satisfies`.
- Update `ts/scripts/release.ts` `stageExport()` to recursively rewrite nested condition objects:
  - String targets matching `./src/*.ts`: if inside a `"types"` key, rewrite to `./dist/*.d.ts`;
    otherwise rewrite to `./dist/*.js`. (Top-level string targets keep existing behavior:
    `{ types: "./dist/*.d.ts", default: "./dist/*.js" }`.)
  - Verify `ts-npm-plan.sh check` resolves `@libo11y/rum-expo-router/universal` under Node
    (`default` -> `./dist/universal-web.js`), `ts-release-check.sh` verifies all staged files exist
    in the tarball, `ts-browser-bundle-check.sh` bundles `browser`/`default` with zero Node/RN
    imports, and `ts-rn-bundle-check.sh` bundles `react-native` cleanly.
- Update `ts/scripts/size.ts` `workspaceResolver` to resolve condition objects (`react-native` when
  building RN entries, `default` for browser entries).
- Add `api/rum-expo-router-universal.api.md` built from `src/universal.ts`.

**Public surface of `@libo11y/rum-expo-router/universal`:**

- `UniversalRumOptions`:
  - Shared: `serviceName`, `environment`, `serviceVersion?`, `endpoint`, `propagateTo?`, `consent?`,
    `sessionSampleRate?`, `maxBufferedErrors?` (default `20`), `expoRouter?` (default `true`),
    `onReady?: (handle: UniversalRumHandle) => void`, `onError?: (error: unknown) => void`.
  - `web?: { maskRoot?: boolean; deferUntilFirstPaint?: boolean; collectors?: ...; instrumentations?: ... }`.
  - `native?: { clientToken?: string; accessibilityNames?: boolean; collectors?: ...; instrumentations?: ... }`.
- `UniversalRumHandle = { readonly rum: Rum; readonly consent: Consent; readonly telemetry: Telemetry }`.
- `createUniversalRum(options)` (lazy memoized loader with safe-mode try/catch returning `undefined`
  on failure and logging one `console.warn`), `createBufferingRum(maxErrors = 20)`, `darkRum`.
- `<UniversalRumProvider config={...} fallback={...} onReady={...}>`:
  - **Web (`universal-web.ts`)**: guards `typeof document === "undefined"` for SSR/Node; waits for
    `afterFirstPaint()` (`requestAnimationFrame` + `setTimeout(0)`) unless disabled; dynamically
    imports `@libo11y/rum` (`await import("@libo11y/rum")`) so the RUM + OTel SDK lands in its own
    async Metro chunk; applies `document.documentElement.setAttribute("data-o11y-mask", "")` when
    `web.maskRoot === true`; calls `setupRum` inside safe-mode wrapper; buffers early `addError`
    calls (bounded) and replays them only through `target.rum.addError` (enforcing consent via
    `on()`); renders `<RumProvider>` + `<RumErrorBoundary fallback={...}>` + `useExpoRouterRum`.
  - **Native (`universal-native.ts`)**: calls `setupRumExpo` with `screens()`, `errors()`, and
    `taps({ accessibilityNames: options.native?.accessibilityNames ?? true })` inside safe-mode
    wrapper; wraps children in `<RumTouchBoundary>` + `<RumProvider>` + `<RumErrorBoundary>` +
    `useExpoRouterRum`.
- `useUniversalRum()`: returns `{ status: "loading" | "ready"; handle?: UniversalRumHandle }`.
- Privacy guarantee: Teeming passes `web: { maskRoot: true }` and `native: { accessibilityNames: false }`,
  preserving its exact masking of channel names and topics.

### S6. Go RUM Gateway (`go/o11yrum`)

Two focused changes only, requiring zero edits to the parent `go/` module:

**1. Source Map v3 index map (`sections`) support + rollback-readable storage:**

- In `go/o11yrum/internal/sourcemap/sourcemap.go`:
  - Support Source Map v3 index maps (`version: 3`, `sections: [{ offset: { line, column }, map: { ... } }]`).
  - Reject any section containing `"url"` (never fetch remote sections: `ErrRemoteSection`) and
    reject nested index maps, negative offsets, non-monotonic/overlapping offsets per spec, or
    missing `map`.
  - Enforce aggregate parsing limits across all sections (`defaultMaxSegments = 5_000_000` total
    segments across all sections, aggregate VLQ/bounds validation, `maxSections = 10_000`, total
    input bounded by `MaxUploadBytes`).
  - Add `Flatten(raw []byte, limits Limits) ([]byte, bool, error)`: parses an index map under
    `limits`, merges `sources`, `names`, and offset-shifted VLQ `mappings` into a single canonical
    flat Source Map v3 JSON document (no `"sections"` key, preserving top-level `file` and `debugId`
    and section `sourceRoot` semantics), and validates that the flattened output fits within
    `MaxUploadBytes`.
  - In `sourcemaps.go` `serveUpload`: parse with `sourcemap.Parse`; if input was an index map,
    flatten it before `h.store.Put(ctx, key, flatBytes)` (rejecting with `413`/`422` if flattened
    bytes exceed `MaxUploadBytes`).
  - Result: `sourcemap.Parse` handles index maps directly, AND S3 stores flat v3 JSON readable by
    `v0.8.0` replicas during rolling upgrades and rollbacks. Test with a representative Metro index
    source map fixture proving exact symbolication AND round-trip parsing by a flat-only parser.

**2. Opt-in per-ingress trusted-edge mode:**

- In `go/o11yrum/config.go`:
  - Add optional `TrustedIngresses []TrustedIngressConfig` (`yaml:"trusted_ingresses"`) under
    `EdgeConfig`:
    ```yaml
    edge:
      trusted_ingresses:
        - name: teeming-staging
          listen: ":8081"
          trusted_proxies: ["10.40.0.0/16"]
          forwarded_header: "X-Forwarded-For"    # default X-Forwarded-For; Forwarded rejected
          country_header: "CF-IPCountry"         # optional
          secret_header: "X-O11y-Edge-Secret"    # default X-O11y-Edge-Secret
          secret_file: "/etc/o11yrum-secrets/teeming-staging-edge-secret"
    ```
  - Off by default (`len(TrustedIngresses) == 0` -> gateway binds only `:8080` and behaves byte-for-
    byte identically to `v0.8.0`).
  - Validation rules: unique non-empty `name`, non-empty `listen` that does not overlap `cfg.Listen`,
    `replay.read_listen`, `telemetry.pprof_listen`, or any other trusted ingress; non-empty
    `trusted_proxies` valid CIDRs; non-empty `secret_file` (readable, non-empty trimmed secret);
    non-empty `secret_header` (not `Authorization` or `Cookie`); `forwarded_header` cannot be
    `Forwarded`.
  - Extend `reloadOnHangup` (`cmd/o11yrum-gateway/main.go:404-420`) to reload
    `edge.trusted_ingresses[].secret_file` on `SIGHUP` even when `replay.read_token_file == ""`
    (keeping the previous secret hash on read/empty error).
- Request handling on a trusted ingress listener (`cmd/o11yrum-gateway/main.go`, `ingest.go`,
  `clientip.go`):
  - Dedicated `http.Server` bound on `ing.Listen` (same timeouts, `redactingWriter`,
    `instrument(..., sdk, true)`, graceful drain, and `/_o11y/*` routes).
  - Middleware runs **strictly before** legacy proxy processing (and before `OPTIONS` preflight
    handling, returning standard CORS headers once authenticated):
    1. Parse `r.RemoteAddr`; require it to match `ing.TrustedProxies` (tunnel peer CIDR). If not,
       reject with `403 Forbidden` (never falls through).
    2. Read `r.Header.Values(ing.SecretHeader)` (require exactly one value) and compare SHA-256
       digests in constant time (`subtle.ConstantTimeCompare`) against `ing.secretHash`. If missing,
       duplicate, or wrong, reject with `401 Unauthorized` (never falls through to legacy proxy
       trust!).
    3. Strip `ing.SecretHeader` from `r.Header` so it never leaks downstream.
    4. Attach the validated trusted-edge decision onto `r.Context()` without exposing the raw
       visitor IP: inside `clientip.go` (`h.clientKey`/`h.edge`, preserving the structural privacy
       invariant in `ingest.go:256-259`), extract visitor IP from `ing.ForwardedHeader` on
       non-`OPTIONS` routes (rightmost valid IP not in `ing.TrustedProxies`; if absent/invalid,
       reject `400`), hash it immediately via `h.clientKey`, and trust `ing.CountryHeader`
       (normalized 2-letter ISO code excluding `XX`/`T1`) directly because the Worker hop credential
       (authenticating `request.cf.country`) and tunnel peer CIDR both validated. Authenticated
       `OPTIONS` preflights succeed with standard CORS headers even if probed without
       `X-Forwarded-For`.
  - Existing `:8080` listener, Envoy path, upload authorization (`Authorization: Bearer`), and all
    body limits are 100% unchanged.

## Contract additions and documentation updates

1. **`docs/DESIGN.md`**:
   - Add section **Short-lived isolates and serverless runtimes**: flush within event lifetime
     (`waitUntil`), bounded and best-effort, export failures reported (`o11y.telemetry.dropped`);
     explicitly note the batched-metrics exception for HTTP-wrapped `fetch` handlers (`15 s` default
     when per-request RED metrics are enabled, overridable, while `queue`/`scheduled` and plain
     `setup()` flush changed metrics within the event), warn that calling `setup()` with
     `instrumentServe` without setting an explicit `metricsFlushIntervalMillis` sends one metrics
     POST per HTTP request, distinguish collection eligibility (throttled `fetch` returns before
     collection) from export eligibility (non-empty `DELTA` snapshots always export on eligible
     collections; `CUMULATIVE` snapshots including observables export only when values or pending
     exemplars changed), and document that failed `DELTA` exports cannot be re-collected; isolate
     `service.instance.id` reuses existing rules (random UUIDv4 fallback when no pod identity);
     cumulative series reset per isolate (reconciliation sums per-instance series rather than
     relying on `increase()`/`rate()` across cold starts).
   - Add section **OTLP export guarantees and retry**: standard retryable status codes,
     `Retry-After`, bounded backoff, partial-success reporting, and documented runtime compatibility
     profiles.
   - Document `ForceFlush` and `Detached context (Carrier)` concisely in `docs/DESIGN.md`.
2. **`spec/registry/attributes/o11y.yaml` + `spec/registry/manifest.yaml` + `docs/SPEC.md`**:
   - Add `o11y.durable_object.class` (`public`, `bounded`) and bump spec version `1.4.0` -> `1.5.0`
     (adding `spec/schemas/1.5.0` immutably). Run `make spec-check`, `make spec-generate`, and
     `make spec-drift` (after staging regenerated files across all 14 language targets).
3. **`conformance/vectors/detached-carrier.json`**:
   - Generated from Go (`cd go && go test -run TestVectors -update-vectors .`) and checked by Go
     and TypeScript.
4. **`docs/PARITY.md` & GitHub issues**:
   - Update TypeScript `detached` row to `full` inside the PR that implements it (PR 3), NOT PR 1.
   - Add/update rows for short-lived isolates, multi-carrier queue batch linking, Effect 4
     client/server, universal Expo, and gateway index maps / trusted-edge in their implementing PRs.
   - File one GitHub issue per applicable non-TS language (Go, Python, Rust, Java, .NET, Ruby, Zig)
     for real gaps (short-lived isolate flush/metrics cadence support).
5. **`README.md` & `docs/RUM.md`**:
   - Correct the inaccurate `0.8.0` npm claims (state `0.7.0` on npm / `0.8.0` tarballs until
     `0.9.0` ships, then update to `0.9.0` on release), fix the stale 13-package / `spec 1.3.0`
     paragraph in `README.md`.
6. **Generated agent docs**:
   - Run `make agents` and commit regenerated `agents/` and `go/o11ymcp/internal/docs` corpus on
     every PR that touches docs, READMEs, or `spec/schemas`, verifying `make agents-drift`.

## Compatibility and migration notes

- **Two baselines checked**: npm `0.7.0` (15 existing packages) and `ts/v0.8.0` GitHub Release
  tarballs + committed `ts/packages/*/api/*.api.md` at tag `ts/v0.8.0`.
- **Existing npm packages (`core`, `server`, `web`, `webext`, `react-native`, `rum`, `rum-*`,
  `sourcemaps`, `spec`, `test`)**: keep 100% source and wire compatibility for all existing entry
  points, options, defaults, and wire behaviors against both baselines. `@libo11y/server/edge`
  remains as a compatibility re-export of `@libo11y/core/edge`'s HTTP/protobuf exports.
  `@libo11y/web` and `@libo11y/react-native` keep their `endpoint-and-protocol` env default (wider
  env opt-in), `408` retry, `"gzip"` default, `"http/json"` default, and no `localhost:4318`
  fallback. `@libo11y/rum`'s kill-switch propagation fix (`!killed` on fetch/XHR propagation) is
  recorded in `ts/CHANGELOG.md` as a fix required by invariant 1.
- **Unpublished packages (`@libo11y/workers`, `@libo11y/effect`)**: may change freely before
  `0.9.0`, with every `api/*.api.md` diff documented in `ts/CHANGELOG.md` naming replacements and
  affected consumers (Teeming).
- **Teeming domain metric label**: Teeming keeps `teeming.durable_object.class` on its domain
  metric `teeming.rpc.errors` (`apps/server/src/telemetry.ts:216`) so existing Prometheus queries
  keep working, while spans carry standard `o11y.durable_object.class` + `rpc.system.name` +
  `rpc.method`.
- **Dependency hygiene**: no existing npm package depends on `@libo11y/workers` or `@libo11y/effect`
  (or any new package). Smoke-test `@libo11y/webext` whenever shared browser/transport code changes.

## Test plan

1. **Characterization tests before moving code**: snapshot exact `0.7.0`/`0.8.0` retry, `Retry-After`
   (both upstream-lenient and strict RFC 9110), 5-retry pre-wait Node loop, backoff, timeout, abort,
   mTLS, `408`, keepalive/sendBeacon, and endpoint/env resolution behavior in `server`, `web`,
   `webext`, `react-native`, and `workers`.
2. **Core unit & conformance tests**: `otlp-env` (both default and opt-in profiles), `otlp-retry`
   (all 3 runtime profiles), `otlp-response`, `otlp-compress`, `detached` verified against
   `conformance/vectors/detached-carrier.json` (Go byte-for-byte parity + caller baggage merge), and
   `@libo11y/core/edge` boundary/scope/span-spec/queue-codec tests.
3. **Workers & workerd smoke tests**:
   - Bounded retry inside `5000 ms` `waitUntil` budget (429/503/network retry, 400 fatal,
     `Retry-After` past deadline fails fast).
   - `FlushMetricReader` snapshot-diffing: measure and verify 0 exports on read-only invocations,
     immediate export on write invocations, zero stampede during concurrent read-only flushes while
     an export is in flight, no lost `1 -> 2 -> 1` transitions while `2` is in flight, no lost
     post-collection writes during async export, cumulative retry after failed export, DELTA &
     `lowmemory` temporality (two identical `+1` invocations both export; failed delta export
     reports dropped without claiming retry), `instrument()` 15 s batching on `fetch` +
     `AsyncLocalStorage`-scoped `{ forceMetrics: true }` on `queue`/`scheduled` (verifying
     concurrent `fetch` and `queue` flushes do not race), global `metrics.getMeter()` and
     `ViolationRecorder` coverage, explicit overrides.
   - `instrument({ serve: false })`, DO method/call/stub/alarm/scheduled (`SpanKind.SERVER`)/queue
     primitives, outbox/queue size-limit omission (`checkEventFits` before `attachQueueCarrier` with
     `QUEUE_EVENT_MAX_BYTES`), rollback readability (both revision combinations), origin invariant
     (messages without carrier produce derived jobs without carrier).
   - `createRumProxy`: header stripping (including inbound `cf-ipcountry` and `X-O11y-Edge-Secret`),
     `request.cf.country` rebuild under `trustedEdge`, upload auth allowlist, `cf-connecting-ip` ->
     `x-forwarded-for`.
   - Extend `workerd.test.ts` to cover bounded retry, snapshot-diffing metrics, `serve: false` with
     Effect, DO + queue linked spans, and RUM proxy.
4. **Effect 4 tests**:
   - Client consent, redirect, and destination matrix across BOTH HTTP RPC (unbatched direct
     ancestry + batched linked `RpcClient.batch` ancestry) and WebSocket RPC on web, bare RN, and
     Node/Bun/Workers: before setup, pending, granted, revoked (including revoking consent while a
     WebSocket frame is queued waiting for socket open), killed/safe mode, unapproved origin, custom
     `propagators` header fields and pre-existing header stripping on blocked requests, `https:`
     origin matching `wss:` and rejecting `ws:`, cross-origin `307` redirect stripping on
     Node/Bun/Workers, and default `redirect: "error"` on browser `rpcProtocolHttpLayer` (plus
     documented browser `redirect: "follow"` and bare RN `whatwg-fetch` residuals). Inspect both
     HTTP headers (no `b3`, configured propagator fields only) and decoded request bodies (no
     `traceId`/`spanId`/`sampled` on HTTP; gated on WS). Verify unbatched RPC client span is
     exported and Worker HTTP server span descends from it with at most Effect's HTTP client span in
     between (and batched HTTP descends from `RpcClient.batch` linked to the RPC spans), and RUM's
     fetch patch AND bare RN's XHR patch emit neither span nor header.
   - `Metric.registerUnsafe` pull-only `Counter` & `Frequency` + `metrics-internals.test.ts` loud
     upgrade canary.
   - `sql: { parentConnectSpans: true }` re-parenting `sql.connect` onto active span while skipping
     `DisablePropagation`; `logger.ts` skipping `DisablePropagation` spans.
5. **Universal Expo & Metro packed tests**:
   - Unit tests for `universal-web.ts` (SSR guard, after-first-paint async dynamic import,
     `data-o11y-mask`, bounded error buffer under consent, safe mode) and `universal-native.ts`
     (`setupRumExpo`, `taps({ accessibilityNames: false })`, `RumTouchBoundary`, safe mode).
   - Packed consumer verification: `scripts/ts-npm-plan.sh check`, `scripts/ts-release-check.sh`,
     `make ts-size`, `make ts-rn-check` (packed Android/iOS Metro export within
     `ts/rn-bundle-budget.json`), `make ts-rn-ios` (or existing iOS fixture check), and Teeming's
     Metro web export verifying `@libo11y/rum` is split into an async chunk outside the initial
     bundle.
6. **Go gateway (`go/o11yrum`) tests**:
   - Metro v3 index source map fixture: upload, flatten (preserving `file` & `debugId`), S3 storage,
     symbolication, flat-only v0.8.0 parser round-trip compatibility, remote `url` section
     rejection, aggregate segment/size limit enforcement.
   - Trusted-edge listener tests with real `ainslies` config shape: valid secret + tunnel CIDR ->
     200 with visitor IP & country; `OPTIONS` preflight with valid secret + CIDR -> 204 with CORS
     headers; missing/wrong/duplicate secret -> 401 (no fallback); wrong CIDR -> 403; forged headers
     stripped/ignored; `SIGHUP` secret reload even without `replay.read_token_file`; `:8080` Envoy &
     other stages unaffected; `GOWORK=off` checks and `make o11yrum-image`.
7. **Every PR gates**: CI green, `make ts-check` (lint, typecheck, build, `api:check`, bun + node
   tests), `make ts-size`, `make agents-drift`, `make rum-e2e` and `make ts-browser-test` on
   browser/RUM PRs, `make ts-rn-check` on RN/Expo PRs, `make spec-check spec-drift` on contract
   PRs. Parallelism capped at `<= 8` (1/4 of 32 cores). Never run `bench:browser` locally.

## PR plan, release order, and rollout plan

### Small PR plan (maximizing parallel execution in isolated worktrees)

1. **PR 1 (libo11y: Contracts, Design, Spec & Conformance Vectors):**
   `docs/design/2026-12-06-ts-consolidation-design.md`, `docs/DESIGN.md` (short-lived isolates with
   batched-metrics exception, OTLP export guarantees, `ForceFlush`, detached `Carrier`),
   `spec/registry/attributes/o11y.yaml` (`o11y.durable_object.class`) + `manifest.yaml` (`1.5.0`) +
   regenerated spec targets (`make spec-check spec-generate spec-drift`),
   `conformance/vectors/detached-carrier.json` + `go/vectors_internal_test.go`, `README.md` &
   `docs/RUM.md` corrections, `make agents`. (Does NOT mark TS `detached` `full` in `PARITY.md` yet.)
2. **PR 2 (libo11y: Go RUM Gateway, parallel with PR 3/4):** `go/o11yrum` Source Map v3 index map
   support + flat-v3 storage normalization + `edge.trusted_ingresses[]` dedicated-listener mode +
   `SIGHUP` reload + tests + `go/o11yrum/CHANGELOG.md`. Independent of TS PRs!
3. **PR 3 (libo11y: Core OTLP Policy, Edge Layering & Detached Context):** Characterization tests
   first; `@libo11y/core/internal` shared OTLP policy & `PROPAGATION_SYMBOL`; `@libo11y/core/edge`
   (HTTP, protobuf metrics, Workers span specs & queue carrier codec) + `@libo11y/server/edge`
   compat re-exports; `@libo11y/core` `detached` (`Carrier`) tested against Go conformance vectors;
   update `docs/PARITY.md` TS `detached` -> `full`; `make agents`.
4. **PR 4 (libo11y: Runtime Adapters & Propagation Gates, after PR 3):** Thin senders over
   `@libo11y/core/internal` in `@libo11y/server` (consuming `resolveOtlpSignalConfig` as sole config
   owner and calling `convertLegacyHttpOptions` strictly for `agentFactory`), `@libo11y/web`
   (`ws:`/`wss:` `shouldPropagate`, `PROPAGATION_SYMBOL`, default `endpoint-and-protocol` env
   profile + opt-in full profile), `@libo11y/webext` (smoke-tested), `@libo11y/react-native`
   (`untracedFetch` depth-guarded seam + `PROPAGATION_SYMBOL`), `@libo11y/rum` (consuming core's
   resolved protocol instead of `core-setup.ts:293-308` duplicate + `!killed` propagation gate +
   `PROPAGATION_SYMBOL`).
5. **PR 5 (libo11y: `@libo11y/workers`, parallel with PR 6 & PR 7 after PR 4):** Drop
   `@libo11y/server` dep, bounded retry, snapshot-diffing `FlushMetricReader`,
   `instrument({ serve: false })` + `queue` carrier links + `forceMetrics: true` for `queue`/`scheduled`,
   composable DO/alarm/scheduled/queue adapters over `@libo11y/core/edge`, `createRumProxy`
   (`request.cf.country` + inbound header stripping), extended `workerd` smoke tests, `PARITY.md`
   update.
6. **PR 6 (libo11y: `@libo11y/effect`, parallel with PR 5 & PR 7 after PR 4):** Client single-carrier
   HTTP & WS RPC propagation (`httpClientLayer`, `stripHttpRpcSerialization`,
   `rpcProtocolHttpLayer`, `webSocketConstructorLayer`, `gateWebSocketConstructor`,
   `gateSocketRpcProtocol`, `createTelemetryRef`, `clientLayer`), server/Workers combinators over
   `@libo11y/core/edge`, `sql: { parentConnectSpans: true }`, `Metric.registerUnsafe` pull support +
   `metrics-internals.test.ts`, `logger.ts` `DisablePropagation` fix.
7. **PR 7 (libo11y: Universal Expo & Release Tooling, parallel with PR 5 & PR 6 after PR 4):**
   `ts/scripts/release.ts` & `ts/scripts/size.ts` nested condition-object staging;
   `@libo11y/rum-expo-router/universal` (`universal.ts`, `universal-web.ts`, `universal-native.ts`);
   packed Metro web/iOS/Android verification within `ts/rn-bundle-budget.json`; `ts/CHANGELOG.md`
   migration notes; `PARITY.md` & `make agents`.

Each PR undergoes Council review (Claude Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, all high reasoning,
read-only) until accepted (zero blocking findings and >= 9 on every axis on the same revision),
with rounds and scores recorded in the PR description.

### Release order

0. **Spec release (`spec/v1.5.0`):** before tagging any package that stamps
   `https://schemas.o11y.ing/libo11y/1.5.0`, publish `spec/schemas/1.5.0` to the schema host
   repository per `docs/SPEC.md`, run `make schema-published` to verify a byte-for-byte match at
   `https://schemas.o11y.ing/libo11y/1.5.0`, and then tag `spec/v1.5.0`.
1. **Gateway release (`go/o11yrum/v0.9.0`):** bump `O11YRUM_RELEASE_VERSION`,
   `scripts/o11yrum-release-check.sh`, `go/o11yrum/CHANGELOG.md`; verify `GOWORK=off`,
   `make o11yrum-release-check`, `make o11yrum-image`; merge, tag `go/o11yrum/v0.9.0`, wait for
   workflow to publish and attest `ghcr.io/libo11y/o11yrum-gateway:0.9.0`, verify digest with
   `gh attestation verify`.
2. **TypeScript npm bootstrap + release (`ts/v0.9.0`):**
   - Bootstrap `@libo11y/workers` and `@libo11y/effect` with distinct zero-dependency **`0.0.0`**
     placeholder packages (cleanly installable with no missing npm dependencies) using the
     `portal-account-setup` npm runbook (`script -qfc ... --auth-type=web`, send owner the
     `auth/cli` URL for one passkey approval with 5-minute skip), and in the same 5-minute window
     configure GitHub OIDC trusted publishers via
     `npx -y npm@11.15.0 trust github @libo11y/workers --file release.yml --repo libo11y/libo11y --allow-publish --yes`
     and the same for `@libo11y/effect`.
   - Bump all 17 packages to `0.9.0`, update `api/*.api.md`, `ts/CHANGELOG.md`, `TS_RELEASE_VERSION`,
     `scripts/ts-release-check.sh`, `README.md`, `docs/RUM.md`, run `make agents`.
   - Run `scripts/ts-npm-plan.sh plan` and require `publish` for **all 17 `0.9.0` packages**
     (including both `@libo11y/workers` and `@libo11y/effect`) before tagging.
   - Run `scripts/ts-release-check.sh v0.9.0` on a clean tree and smoke-test exact packed tarballs
     in a clean consumer (including Expo Metro web/iOS/Android within budget).
   - Merge, tag `ts/v0.9.0`, wait for release workflow; if npm publishing fails on any npm-side bug,
     verify complete tagged artifacts and create the GitHub Release from `ts-packs`.

### Rollout & rollback order

Every live change on `eks-1` covered by the `ainslies` "Explain before you change" rule (Deployment
rolls, Service/ConfigMap/NetworkPolicy mutations, and live Worker route switches) is explained to
the owner with target, dependents, and rollback, and confirmed before applying.

1. **Deploy `o11yrum-gateway:0.9.0` in `ainslies`** (new worktree from `origin/main`; owner
   confirmation for Deployment roll): pin verified digest in
   `gitops/eks/tenants/ainslies/o11y-rum/deployment.yaml` with `trusted_ingresses` disabled; confirm
   running Teeming staging Worker and Envoy (`lor-portal`) still succeed.
2. **Wire trusted-edge secret**: add `teeming-staging-edge-secret` to AWS Secrets Manager
   `eks-1/ainslies/o11y-rum` + `externalsecret.yaml` (asking owner only if access is missing) and
   Alchemy secret binding for Teeming staging.
3. **Migrate Teeming** (re-verify newest local/origin `main`, currently `48cd75f`; keep PR branch
   local until owner publishes/approves any unpublished prerequisites):
   - Update direct `@libo11y/*` deps and root `overrides` together to `0.9.0`; verify clean
     `bun install --frozen-lockfile`.
   - Delete `apps/server/src/rumProxy.ts`, `apps/client/scripts/flatten-source-map.ts`,
     `apps/client/src/lib/http.ts` workaround, generic DO/queue/alarm/cron/`sql.connect` wrappers
     and `METRICS_FLUSH_INTERVAL_MILLIS` in `apps/server/src/telemetry.ts`, and
     `apps/client/src/telemetry/{runtime.tsx,runtime.native.tsx,dark.ts,safe.ts}`.
   - Keep `O11yServices.ts`, Alchemy wiring, `settings.ts`, `consent.ts`, slim `Telemetry.tsx`,
     `CrashScreen.tsx`, `teeming.*` domain metrics (`teeming.rpc.errors` with
     `teeming.durable_object.class`, `teeming.queue.batch.size`, `teeming.messages.sent`,
     `teeming.fanout.deliveries`, `teeming.websocket.connections`), web `maskRoot: true`
     (`data-o11y-mask`), and native `accessibilityNames: false`.
   - Wire ALL 4 HTTP RPC clients (`api.ts`, `searchApi.ts`, `adminApi.ts`, `files.ts`) and WebSocket
     `channelConnection.ts` through `@libo11y/effect`'s single-carrier client layers.
   - Wire outbox + queue `_o11y` carrier attachment/extraction across `ChannelObject`,
     `WorkspaceObject`, `ProjectionQueue`, `MentionFanOutQueue`, and `PushQueue`, running
     `checkEventFits` before `attachQueueCarrier(..., { maxBytes: QUEUE_EVENT_MAX_BYTES })`,
     replacing Teeming's `queueBatches` (`outbox.ts:52-73`, used in `ChannelObject` and
     `WorkspaceObject`) and the count-only batching in `enqueueFanOut` and `enqueuePush`
     (`Api.ts:258-295`) with `batchQueueMessages` (`200_000`-byte cap) and deleting `queueBatches`,
     while preserving `originCarrier` strictly without substituting consumer spans on missing origins.
   - Add TCP port `8081` alongside `8080` in Teeming's staging `cloudflared-egress` `NetworkPolicy`
     (`infra/eks1.ts:237`) so staging's tunnel can reach `:8081` while keeping `:8080` open for
     rollback.
   - Deploy staging (`KUBECONFIG=~/.kube/configs.d/ainslies-eks-1.yaml bunx alchemy deploy --stage staging`)
     pointing `RUM_GATEWAY` at existing `:8080` ingress first.
4. **Staged cutover to trusted-edge enforcement**:
   1. Gateway tests with real `ainslies` config prove `:8081` isolates `teeming-staging`, accepts
      valid secret + tunnel CIDR, rejects missing/wrong secret (`401`) and wrong CIDR (`403`), and
      leaves `:8080` untouched.
   2. With owner confirmation (`ainslies` Deployment/ConfigMap/Service/NetworkPolicy roll), stand up
      `:8081` (`containerPort: 8081`, ClusterIP Service `o11yrum-gateway-teeming-staging:8081`,
      `NetworkPolicy` ingress rule on `8081` selecting ONLY `kubernetes.io/metadata.name: teeming-staging`
      + `app: cloudflared`, and `edge.trusted_ingresses`) beside existing `:8080`. Probe through the
      staging tunnel: verify `cloudflared` does not append to `X-Forwarded-For`, valid secret -> 200
      with visitor IP and `request.cf.country`-sourced country, missing/wrong secret -> 401; confirm
      Envoy and existing `:8080` route still succeed.
   3. With owner confirmation, switch staging's Worker `RUM_GATEWAY` binding from `:8080` to `:8081`
      with the edge secret and repeat all probes.
   4. **Rollback**: route staging Worker back to `:8080` without credentials before reverting Worker
      revision; keep previous gateway image digest (`0.8.0`), config, `:8080` egress rule, and
      Teeming revision ready.
5. **End-to-end staging verification (Brief Section 7)**: record query windows, revisions, and trace
   IDs proving: browser -> RPC client span -> Worker server span -> non-zero DO client span -> DO
   RPC handler span (with `o11y.durable_object.class`) -> SQL spans; zero trace context in headers
   or decoded RPC bodies before consent and after revocation; queue consumer span linked to
   originating request through outbox + alarm drain; Loki logs with trace/span IDs; Prometheus
   per-series eviction reconciliation (`N + M` exact total without `increase()`/`rate()`, plus
   measured OTLP `/v1/metrics` requests per read-only event); RUM views/vitals/errors with Metro
   source map symbolication and country; web click & native tap action records with synthetic
   accessibility label absent from both; code deletion audit.
