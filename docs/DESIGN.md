# libo11y design contract

This document defines the cross-language contract every libo11y implementation
follows. Language-specific documents describe how each implementation expresses
the contract in native idiom.

## The problem

Every service team writes the same 100-plus lines of OpenTelemetry setup:
resource composition, exporter wiring, propagator installation, log
correlation, shutdown ordering. Most get at least one of these wrong: severed
trace propagation, logs that cannot be joined to traces, shutdown that drops
buffered telemetry, or a library that crashes its host. libo11y packages the
correct answers once per language.

## Signals

All three signals are first-class and OTLP-native:

- **Traces**: W3C Trace Context propagation, parent-based sampling that honors
  inbound sampling decisions, exemplar linkage into metrics.
- **Metrics**: OTEL semantic conventions only (for example
  `http.server.request.duration` in seconds). No Prometheus-style
  `_total`/`_seconds` hand-rolled naming, and no registries or scrape
  endpoints of libo11y's own. One standard route to a scrape endpoint
  remains in Go: exporter selection is delegated to OpenTelemetry's
  autoexport, so `OTEL_METRICS_EXPORTER=prometheus` starts upstream's
  Prometheus exporter. TypeScript, Zig, Python, C, and Rust reject that value.
  Runtime metrics on by default (Zig, C, and Rust collect semantic-convention
  process metrics, as they have no garbage-collected runtime; Python collects
  `cpython.gc.*` and `process.*` using only the standard library).
- **Logs**: the language's standard structured-logging facade is the front
  door (Go: `slog`; Python: stdlib `logging`; Ruby: stdlib `::Logger`; .NET: `Microsoft.Extensions.Logging.ILogger`; Rust: `tracing`; Java: SLF4J; Swift: swift-log). TypeScript has no such
  facade, so there the front door is the libo11y logger, and an option routes
  `console` calls into it. In Zig, `std.log` takes no context argument, so
  the correlated front door is `sdk.logger()` taking an explicit
  `o11y.Context`, while `pub const std_options = o11y.std_options;` routes
  `std.log` into the pipeline (with optional synchronous correlation via
  `o11y.bindThread`). In C, which has no standard structured logger, the front
  door is `o11y_log_*` taking an explicit `const o11y_ctx_t *` (or `NULL`
  outside a span).
  Records flow to both a console stream and the OTLP pipeline, both carrying
  the active trace and span identifiers.

## One identity, three surfaces

A request's trace identity lives in the active span context and nowhere else.
Logs read it at emission, spans carry it natively, and outgoing requests
inject it as W3C `traceparent`/`tracestate`. Implementations must not maintain
parallel trace-ID state, and propagation helpers must not depend on process
globals: extraction and injection behave identically whether or not global
propagators are installed. The released libraries do not meet this rule
everywhere yet, and [PARITY.md](PARITY.md) lists where.

### Client propagation and redirect constraints

Client HTTP instrumentation injects propagation headers only when recording is
active (consent granted, SDK enabled, not killed) and the target URL passes the
destination and ignore-URL gates, stripping configured propagator headers on
blocked requests.

A server SDK turned off with `OTEL_SDK_DISABLED` is the exception. It records
nothing, but it still passes an inbound trace on, so a disabled service does not
cut a trace in two. The OpenTelemetry specification says that the variable has no
effect on propagators.

Redirect enforcement depends on what the host platform's HTTP stack exposes:

- **Server and edge runtimes** (Node, Bun, Cloudflare Workers, and other
  non-browser HTTP clients): redirects can be inspected hop by hop (for example
  `redirect: "manual"` in Fetch or a custom `CheckRedirect` hook in Go),
  re-evaluating destination and ignore-URL gates on every hop and stripping
  configured propagator headers before following an unapproved or ignored
  redirect target.
- **Browsers**: WHATWG Fetch returns an opaque `opaqueredirect` response
  (`status: 0`, empty `Location`) under `redirect: "manual"`, so browsers cannot
  inspect redirects hop by hop in JavaScript. RPC clients whose endpoints do not
  redirect default to `redirect: "error"` (overridable), preventing redirected
  requests from carrying trace headers past the gate. Generic browser HTTP
  instrumentation preserves `redirect: "follow"` by default so telemetry never
  breaks redirecting requests (with opt-in `redirect: "error"`): under
  `redirect: "follow"`, a permissive-CORS cross-origin redirect target or a
  same-origin redirect to an ignored URL can still receive headers injected on
  the initial request.
- **Bare React Native**: `whatwg-fetch` runs over `XMLHttpRequest` and ignores
  `redirect` modes (`"manual"` and `"error"` have no effect in JavaScript). As a
  platform residual, callers must restrict `propagateTo` to trusted,
  non-redirecting API origins.

## Three-way reconciliation (logs, traces, metrics)

Every implementation must close the correlation triangle across all three
signals:

- **Log to trace**: every log record emitted inside a span carries the
  span's trace and span IDs, on every sink.
- **Trace to wire**: spans propagate identity via W3C context on ingress
  and egress.
- **Metric to trace**: implementations must emit metric **exemplars**. Any
  measurement taken inside a sampled span stamps that span's trace and span
  IDs onto the metric data point, for both library-emitted instruments
  (HTTP/RPC durations) and application instruments. The default filter is
  trace-based (exemplars only from sampled spans); always-on and always-off
  must be selectable in code and via `OTEL_METRICS_EXEMPLAR_FILTER`.

The result is reconciliation across all three signals, with one
qualification. Logs and spans join on trace ID for every record emitted
inside a span. Metrics join only through exemplars, which exist only on
data points that a measurement inside a sampled span produced: from a
latency histogram bucket to a trace that landed in it, from that trace to
its logs, and from a log line to the metrics through the exemplars its
trace stamped. Unsampled traffic, and measurements taken outside any span,
reconcile to no trace. The test harness must expose recorded exemplars so
applications can assert the triangle in their own suites.

## Lifecycle

- Initialization is explicit (no import-time side effects) and returns an
  owned handle.
- Two primary construction paths: a non-global constructor for tests and dependency
  injection, and a setup path that additionally installs process globals so
  third-party instrumentation works untouched. Double global setup is a typed
  error, not a crash. Where a host framework already builds and wires the
  OpenTelemetry SDK providers (such as Spring Boot 4.2+ in Java), an
  implementation may also offer an **attach** path (`O11y.attach`) that binds a
  `Telemetry` handle onto those host-owned providers after verifying libo11y's
  single policy-enforcing processor front sits ahead of every downstream span
  and log processor. Attached mode never installs process globals and still
  owns bounded concurrent shutdown across all three signals while delegating
  host bean destruction to non-blocking `shutdown()`.
- Initialization fails fast on configuration errors with typed, inspectable
  errors. It never panics, never exits the process, and never blocks on
  collector connectivity (exporters dial lazily).
- Shutdown is idempotent, bounded by caller deadline (with a sane default),
  flushes every signal concurrently under that one deadline (so a hung
  exporter on one signal cannot starve the others), and reports per-signal
  failures in an aggregated, inspectable error. A telemetry library must never be the reason its host
  fails; it must also never silently drop buffered telemetry without saying so.

## ForceFlush

`ForceFlush` exports buffered spans, metrics, and logs on demand without
shutting the SDK down. Like shutdown, it is bounded by a caller deadline (with
a sane default), flushes all three signals concurrently under that one deadline
so a slow or failing exporter on one signal cannot starve the others, never
panics, and returns an aggregated, inspectable per-signal error when any signal
fails to flush. In isolate runtimes where concurrent requests cannot share
in-flight I/O handles across invocations, a flush waits only for the exports it
initiates itself rather than waiting on exports started by another invocation.

## Short-lived isolates and serverless runtimes

Serverless and isolate runtimes (such as Cloudflare Workers and Durable
Objects) freeze timers between invocations and can evict an isolate without
running a shutdown hook. Implementations targeting these runtimes follow four
rules (for TypeScript `@libo11y/workers`, the dirty-aware and throttled metrics
flushing below is the `ts/v0.9.0` target contract; `ts/v0.8.0` flushes on a
15 s interval without snapshot comparison):

1. **Event-scoped flush**: each completed event's telemetry is flushed within
   the event's lifetime (for example via `waitUntil`), bounded by a deadline
   and best effort. Export failures never fail the host event and are reported
   through structured diagnostics (`o11y.telemetry.dropped` / per-signal export
   reports).
2. **Dirty-aware metrics flushing and the batched-metrics exception**: to avoid
   both eviction loss on low-volume handlers and redundant `/v1/metrics` POSTs
   on read-only invocations, plain `setup()` defaults to flush-on-change
   (`metricsFlushIntervalMillis: 0`) for cumulative snapshots, exporting when
   collected cumulative metrics (or pending exemplars) have changed since the
   last confirmed export. As an explicit batched-metrics exception, HTTP-wrapped
   `fetch` handlers (such as `instrument()` with per-request HTTP RED metrics
   enabled) default to 15 s batching (`metricsFlushIntervalMillis: 15000`,
   overridable), while `queue` and `scheduled` handlers force changed metrics
   within the event so mixed workers do not lose queue or cron counts to the
   `fetch` throttle.
   - **Warning**: calling plain `setup()` together with `instrumentServe`
     without setting an explicit `metricsFlushIntervalMillis` flushes changed
     HTTP metrics on every request, sending one metrics POST per HTTP request.
   - **Collection vs. export eligibility (delta and time-varying instruments)**:
     collection is eligible when `metricsFlushIntervalMillis` is `0`, when the
     configured interval has elapsed (`due()`), or on a forced `queue` or
     `scheduled` flush; under a throttled `fetch` handler
     (`metricsFlushIntervalMillis > 0`), the throttle returns before collection,
     so all instruments (including `DELTA` and observables) follow the
     configured batching window and measurements recorded before the next
     eligible collection can be lost if the isolate is evicted. Once a snapshot
     is collected, export eligibility depends on temporality: any `DELTA`
     snapshot (under `delta` or `lowmemory`) with data points always exports on
     that eligible collection, whereas a `CUMULATIVE` snapshot exports only when
     collected values (including changing cumulative observables/gauges) or
     pending exemplars differ from the last confirmed or dispatched snapshot (an
     unchanged cumulative observable is suppressed). Because collecting a
     `DELTA` snapshot drains the accumulator, a failed `DELTA` export cannot be
     re-collected on a later flush and is reported as dropped.
3. **Isolate `service.instance.id`**: isolate runtimes reuse the existing
   specification rules for `service.instance.id` (deriving a random UUIDv4 per
   isolate when no Kubernetes pod identity is present).
4. **Cumulative resets across cold starts**: cumulative counters and histograms
   reset whenever a new isolate starts. Reconciliation across cold starts sums
   per-instance series (grouped by `service.instance.id`) rather than relying on
   single-series `increase()` or `rate()` across isolate lifetimes.

## OTLP export guarantees and retry

OTLP/HTTP exporters follow a shared export and retry contract while preserving
runtime compatibility profiles where host physics differ:

- **Retryable status codes**: the OTLP/HTTP specification lists HTTP `408`,
  `429`, `502`, `503`, and `504` (plus transient network errors) as retryable,
  while other `4xx` responses fail immediately. Browser and mobile transports
  retry all five codes (`408`, `429`, `502`, `503`, `504`) and may persist
  failed batches to an offline queue. As a compatibility choice matching
  upstream `@opentelemetry/otlp-exporter-base` and Go's `otlptracehttp`,
  TypeScript `@libo11y/server` (and `@libo11y/workers`) omits `408` and retries
  `429`, `502`, `503`, and `504`. Other upstream native SDKs follow their own
  OTLP-spec classifiers; any deviation is recorded in [PARITY.md](PARITY.md).
- **`Retry-After` handling**: retryable responses carrying a `Retry-After`
  header (delta-seconds or HTTP-date) adjust the next retry delay according to
  the runtime's profile (strict RFC 9110 parsing on browser, mobile, and edge
  transports; upstream-compatible parsing on server transports), bounded by the
  remaining export deadline.
- **Bounded backoff with jitter**: retry delays grow exponentially with jitter
  up to a profile-defined cap and never exceed the caller or export deadline
  (timers are clamped to safe platform limits such as `2^31 - 1` ms).
- **Partial-success reporting**: on HTTP `2xx` responses (except fire-and-forget
  unload/beacon paths), exporters inspect a bounded response body for OTLP
  `partialSuccess` rejection counts and warn or report rejected items without
  failing the `2xx` export.
- **Runtime compatibility profiles**:
  - *Native server SDKs (Go, Python, Rust, Ruby, Java, .NET, Zig, C)*: follow
    the upstream OpenTelemetry OTLP exporter's retry and backoff policy under
    the OTLP specification (or, for Zig/C, the Go upstream policy port), with
    any upstream deviation recorded in [PARITY.md](PARITY.md).
  - *TypeScript server (`@libo11y/server` on Node and Bun)*: up to 5 retries
    after the initial attempt with equal jitter (1 s to 5 s), per-attempt
    timeout computed before backoff waits, `node:http`/`node:https` mTLS and
    custom CA support, and abortable in-flight requests and retry waits.
  - *Browser and mobile*: retries `408`, `429`, `502`, `503`, and `504` with
    strict RFC 9110 `Retry-After` acting as a floor over full-jitter backoff
    (on `429`/`503`), consent gating, offline persistence, and `keepalive` /
    `sendBeacon` unload delivery; default environment reading is limited to
    endpoint and protocol unless full transport environment options are opted
    in.
  - *Short-lived isolates (Workers)*: bounded retry (up to 2 retries / 3 total
    attempts, 200 ms to 1000 ms equal jitter) strictly capped within the shared
    export and `waitUntil` flush deadline, failing fast if the next wait or
    `Retry-After` would exceed the remaining deadline (the `ts/v0.9.0` target
    contract for `@libo11y/workers`; `ts/v0.8.0` sends once without retry).

## Detached context (Carrier)

When an operation hands off asynchronous work (a database outbox row, a queue
message, a scheduled job, or a Durable Object alarm), implementations capture a
self-contained `Carrier` so the later operation can start a new root trace with
a span link back to the originating operation rather than stretching one trace
across unbounded delays.

- **Wire format**: a compact URL-encoded query string produced by Go's
  `url.Values.Encode()` rules (sorted keys `baggage`, `traceparent`,
  `tracestate`; space encoded as `+`; Go `QueryEscape` unescaped byte set). The
  zero carrier serializes to `""` (and SQL `NULL`). Go generates and verifies
  `conformance/vectors/detached-carrier.json`, and TypeScript checks it when
  `detached` lands (other languages adopt it incrementally).
- **Capture**: serializes the active span context into canonical W3C
  `traceparent` and `tracestate` directly, independent of the configured
  propagator. `baggage` is obtained by injecting the context through the
  configured propagator so the SDK's baggage egress filter applies. Capturing
  outside a valid span or on an inert/disabled handle yields the zero carrier.
- **32 KiB bound**: serialized carrier text never exceeds `32768` bytes (32
  KiB). If encoding exceeds the limit, capture drops `tracestate` first; if the
  result still exceeds 32 KiB, it drops `baggage` and preserves `traceparent`.
- **Parsing**: empty text yields the zero carrier. Text longer than 32 KiB,
  malformed query strings, or missing/invalid `traceparent` values fail with a
  typed invalid-carrier error. Malformed W3C baggage members are skipped while
  valid members stay in their original order, capped at the W3C limits of 64
  members and 8192 bytes (baggage text exceeding 8192 bytes is dropped whole),
  leaving valid `traceparent` and `tracestate` intact. Parsed carriers are
  re-canonicalized and re-bounded to 32 KiB.
- **Linking (`StartLinked`)**: starts a new root span from the caller's context
  after stripping only the active span (preserving the caller's ambient
  baggage), merges restored carrier baggage into the caller's baggage with
  carrier keys replacing matching caller keys, and links the new root span to
  the carrier's remote span context (or starts an unlinked root span for a zero
  carrier). Multi-producer batch consumers link to all valid originating
  carriers in the batch, deduplicated by `(trace_id, span_id)` in first-seen
  order.

## Specification and enforcement

Every implementation is bound by the libo11y telemetry specification (see
[SPEC.md](SPEC.md)): a versioned, machine-readable registry of resource
attributes, structured-logging rules, per-signal minimums, a registered
event catalog, and a sensitivity classification. The registry extends
OpenTelemetry semantic conventions and is code-generated into each language
so that runtime validators and the test harness share one source of truth.

Enforcement is layered: a generated typed API, registry policy checks,
init-time validation of the required identity tier, an always-on
emit-time sensitivity layer (secret attributes dropped, PII dropped by
default, on every signal, with documented gaps; see Redaction below), and
CI conformance. Required identity is enforced at init; the hot path only
ever classifies, observes, and counts.

## Minimum identity

An implementation MUST refuse to start telemetry without a usable
`service.name` and a valid `deployment.environment.name`, and MUST derive
`service.instance.id` when absent. The one exception is the migration
switch the specification allows (section 2), which an application sets in
code and which counts each unmet requirement instead of refusing. The full
tiered taxonomy and the SDK-versus-collector division of labor are
normative in the specification.

## Configuration

Precedence, strictly: explicit code option, then standard `OTEL_*` environment
variable, then library default. There is one exception: the kill switch
`OTEL_SDK_DISABLED=true` turns every export off, including exporters
injected in code, because its purpose is to switch telemetry off from
outside the program.

libo11y honors the standard OpenTelemetry environment surface
(`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_*`,
`OTEL_TRACES_SAMPLER`, `OTEL_{TRACES,METRICS,LOGS}_EXPORTER`, and so on) and
never invents a parallel variable for anything OTEL already specifies.
Language implementations delegate env parsing to their OTEL SDK or contrib
packages rather than reimplementing it, where the SDK offers a way to. In
Zig and C, where libo11y owns its pipeline over vendored OTLP protobuf bindings,
Zig setup takes an explicit `o11y.Env` value (such as Zig 0.17's `environ_map`
or `.hermetic`) and never reads the ambient process environment on its own,
while C defaults `o11y_options_t.env_mode` to `O11Y_ENV_PROCESS` and supports
`O11Y_ENV_HERMETIC` and explicit `O11Y_ENV_PAIRS`.
[PARITY.md](PARITY.md) lists the standard variables an implementation does
not honor yet, such as `OTEL_PROPAGATORS`.

The one exception is explicit and opt-in: a hermetic mode (Go:
`WithoutOTELEnv`; TypeScript: `hermetic: true`; Zig: `.env = .hermetic`,
which is the default; Python: `env=libo11y.HERMETIC`; C:
`env_mode = O11Y_ENV_HERMETIC`; Rust: `Builder::without_otel_env()`) in which no `OTEL_*`
variable affects behavior, configuration comes only from code options and
library defaults, and a signal with nothing injected is disabled rather
than built from the environment. In Go, two experimental switches with no
overriding SDK option (`OTEL_GO_X_PER_SERIES_START_TIMESTAMPS` and
`OTEL_GO_X_DEPRECATED_RUNTIME_METRICS`) still apply, and keys named in
`OTEL_RESOURCE_ATTRIBUTES` that the library resource does not define are
exported with empty values because the OTEL providers always merge the
environment resource. In Python, the upstream OTLP exporters still read
`OTEL_PYTHON_SDK_INTERNAL_METRICS_ENABLED` (see [PARITY.md](PARITY.md)).

Service identity: `service.name` must resolve from option or environment;
implementations refuse to start production telemetry as `unknown_service`.
Resources are composed from detectors (host, process, environment) with
explicit attributes taking highest precedence; in Zig, where binaries embed
no module build info, `libo11y.addBuildInfo` optionally stamps VCS and
version metadata at build time. libo11y's own attributes and
generated constants follow a single pinned semantic convention version per
release. Upstream instrumentation and detectors emit the attributes of the
semconv release they were built against, which can be newer than the pin.

## Redaction

Three complementary layers, all language-idiomatic:

1. **Capture-time**: type-level protection so sensitive values render redacted
   wherever they are logged (Go: `slog.LogValuer`; Zig: `o11y.redact.Secret`,
   `Masked`, and `Struct` guarding `std.fmt`, `std.json`, and the logger;
   Python: `libo11y.redact.Secret`, `Masked`, and `@redacted` dataclass
   decorator;
   C: `o11y_log_kv_secret`, `o11y_log_kv_masked`, `o11y_redact_secret`, and
   `o11y_redact_mask`;
   Rust: `libo11y::redact::{Secret, Masked}` and `#[derive(Redact)]` guarding
   `Debug`, `Display`, `serde::Serialize`, and `tracing` fields recorded with
   `%` or `?`; Java:
   annotation processor or wrapper types).
   Protections: `mask` (same-length X string), `redact` (literal `REDACTED`),
   `omit` (field absent). Strictest wins through nesting. Two more tag
   values are accepted as synonyms: `confidential` masks and `secret`
   redacts. Of the specification's sensitivity classes only `secret` is a
   tag value. `public`, `internal` and `pii` are not; an unknown tag fails
   closed to `redact` at runtime where tags are strings (Go), raises
   `TypeError` at class definition time in Python, or fails at
   compile time where tags are comptime-checked (Zig).
2. **Emit-time replacer**: an attribute-replacer hook applied to every log
   record on every sink of the language's logging facade (Go: every slog
   sink; records from other log bridges do not pass through it), as a
   catch-all for third-party attributes.
3. **Specification classification**: one sensitivity policy per SDK
   decides, by attribute key, what happens to every attribute the
   specification, or an application registry loaded at setup, classifies:
   secrets are always dropped, and PII is dropped (the default), replaced
   by a keyed HMAC token, or kept, per the configured mode. Every signal
   asks the same policy, so the signals cannot drift apart. In Go its
   enforcement points are the classifying wrapper on each slog sink; a
   processor on the SDK's OTLP logger provider, covering every other log
   bridge; wrappers around the span exporter and each injected span
   processor's end-of-span callback (span, event, and link attributes);
   the resource, classified once at construction; and the metric views and
   exemplar reservoirs of every stream of the SDK's own instruments, where
   PII is dropped even in hash mode because a token per value would
   multiply series cardinality. Metrics from metric producers bypass views
   and are not classified. The policy runs after the user replacer, so
   renaming a key to a classified name cannot bypass it.

Key-based classification is not fail-closed: a value under a key that
neither the specification nor an application registry classifies passes
through, and that gap is the capture-time layer's job. Log bodies and
other free text (span names, span status descriptions, span event names),
instrumentation scope attributes, metrics from metric producers, members
of map-valued span and metric attributes, attributes a span processor
reads at span start, and baggage are outside the policy; each
implementation documents these gaps with its per-signal guarantees (see
[SPEC.md](SPEC.md), section 5). Baggage egress passes through a filter
seam on every propagator; by default its predicate allows every key (Go
and TypeScript expose no public option to change it yet, while Zig
exposes `Options.baggage_egress_allow`, Python exposes
`Options.baggage_egress_allow`, and C exposes
`o11y_options_t.baggage_egress_allow`).

## Testability

Each implementation ships a hermetic test harness built on the OTEL SDK's
in-memory recorders and readers. The harness never mutates process globals,
runs in the hermetic mode above so ambient `OTEL_*` configuration does not
change its behavior, is safe under parallel tests,
and lets consumers assert emitted spans, metrics, and log records,
including correlation between them and conformance to the specification,
in ordinary unit tests. One global is unavoidable in TypeScript:
OpenTelemetry JS keeps one context manager per process, so the recorder
installs one when none is registered and removes it when the last recorder
shuts down.

## Conformance

Two kinds of cross-language conformance exist, and only the first is built.

Shared cases and vectors live under `conformance/` today. They fix the
outputs implementations reproduce exactly: the application registry check, the
instance ID derivation, the PII token, endpoint sanitizing, and (checked by Go
today, with TypeScript next) detached carrier encoding and parsing. The
registry cases are hand-written, and Go generates the JSON vectors. The Go,
TypeScript, Zig, Python, C, and Rust suites test against the core shared
vectors.

The OTLP payload corpus is future work. It will run each implementation's
example app against a shared OTLP capture harness and diff normalized
payloads: resource attributes, metric names against the pinned semconv,
trace/log identity equality, histogram bucket agreement. Its golden
payloads will also live under `conformance/` and be regenerated
deliberately when the semconv pin moves.
