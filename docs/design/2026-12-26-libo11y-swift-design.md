# libo11y Swift

Date: 2026-12-26. Status: approved by the owner on 2026-12-27, after three council rounds.

## Goal

libo11y Swift implements the design contract in [DESIGN.md](../DESIGN.md) and the RUM contract in [RUM.md](../RUM.md) for Swift programs. The core runs on Apple platforms and on Linux. RUM runs on iOS and iPadOS. libo11y owns the whole telemetry pipeline, as the Zig implementation does. It is released as `swift/v0.1.0` once every milestone below has landed.

This is step L9 of the [family design](2026-11-18-libo11y-family-design.md) and part of step R8 of the [RUM design](2026-11-27-libo11y-rum-design.md). Where this document differs from them, this document wins. The main difference is that decision D13 of the family design planned to build on opentelemetry-swift.

## Where things stand

- The repository has no `swift/` directory.
- The gateway accepts `ios` as an `o11y.rum.platform` value, stores dSYMs and resolves native frames.
- `@libo11y/react-native` has an Expo module in Swift, about 540 lines, that keeps MetricKit reports. The rules that match a report to its session and view are in TypeScript, in `ts/packages/rum-react-native/src/native-reports.ts`.
- CocoaPods trunk stopped accepting new pods and versions in December 2026.
- The specification has no mobile vitals. The tag `spec/v1.5.0` exists and its schema file is served, although SPEC.md still says it is unreleased.

## Findings that shaped the design

### OpenTelemetry Swift 3.0.0

The first draft of this design wrapped OpenTelemetry Swift 3.0.0. Probes on Linux with Swift 6.4.4 on 2026-12-26 and a reading of its source found these conflicts.

- An instrument with no registered view exports nothing. A plain counter produced no metrics.
- An integer observable counter exports 0 whatever it records. A delta observable counter that went from 10 to 12 exported 12.
- A counter that passes `Int.max` stops the host process.
- Recording takes a series handle under a lock and uses it after releasing the lock, so delta collection can credit a value to another series. A reviewer measured this with three threads.
- Exemplar state is written without a lock, and an exemplar with no attributes is lost.
- Past 2000 series the SDK prints the attributes and drops the value. It records no overflow series.
- No signal carries a resource schema URL, which SPEC.md requires.
- The exporters send once, without retries. The metric exporter and reader accept no deadline.
- An ambient `TRACEPARENT` becomes the parent of every root span, including after `setNoParent`.
- Most of its protocols are not `Sendable`. On Apple platforms its default context manager is tied to `os.activity`.

Working around these would leave libo11y owning metrics, batching, export, context and shutdown, and depending on upstream only for spans and log records.

### An owned core is feasible

A prototype on 2026-12-26 had a core in the Swift 6 language mode with a task-local span context and typed errors.

- A `@MainActor` class and an actor could both change their own state inside `withSpan` across a suspension.
- Two hundred concurrent child tasks each kept their own span and their parent's trace. `Task {}` inherited the span and `Task.detached` did not.
- A separate target let code written against `OpenTelemetryApi` see libo11y's active span.
- With that target behind a package trait, a consumer that left the trait off resolved only swift-log.
- The tests passed on Swift 6.2.4 and 6.4.4, and under Thread Sanitizer on 6.4.4.
- A second prototype nested libo11y spans and swift-distributed-tracing spans in both directions, each with the right parent. When the bridge is in use, libo11y keeps its context inside that library's task-local value. An explicit root, a stored context and a linked root inside a server span all kept the parent they were given.
- The stripped release binary of the prototype's small consumer was 0.16 MB. A similar program on the upstream SDK and OTLP exporter was 4.5 MB. The prototype has no pipeline, so the finished core will be larger.

### Packaging

SwiftPM reads `Package.swift` only at the root of a repository. It treats only tags such as `0.1.0` or `v0.1.0` as versions and ignores `go/v0.6.0`. It also accepts `0.3` and `0.2.5@swift-6`, and prefers the second form over a higher plain version. The repository has no such tag today.

A prototype put a `Package.swift` at the root of a copy of this repository, with sources under `swift/`. On Linux a separate package resolved it with `from: "0.1.0"`, built it and ran it. `swift test` ran from the root, and an example package under `swift/examples/` built against the root by path. A mirror clone of the GitHub repository is 14.4 MiB and a checkout is 18 MiB.

A tag of the form `vX.Y.Z` at the root would look like a version of a Go module at the repository root. Plain `X.Y.Z` does not.

### Platforms

- On Linux, `URLSession` does not call a per-task delegate for redirects and forwards the request's headers to the redirect target. It does call a session delegate.
- Headers set in `URLSessionConfiguration.httpAdditionalHeaders` are sent even when the request has none.
- SwiftPM downloads and pins a package dependency even when its platform condition is false.
- On Apple platforms, creating a task on an invalidated `URLSession` raises an exception that Swift cannot catch. This comes from public bug reports and has not been tested here.
- On Swift 6.2.3 an app that turns a package trait on cannot resolve the package. On 6.2.4 it can. Xcode projects can turn traits on from Xcode 26.4.
- Background `URLSession` transfers follow redirects without asking the delegate.
- `LoggingSystem.bootstrap` in swift-log stops the process when it is called twice.
- A `UIButton` returns its title as its `accessibilityLabel`, so an app cannot tell a developer's label from visible text.
- MetricKit names the process a report belongs to only from iOS 17. The existing rules drop a report that does not name its process.
- iOS can start a process before the person opens the app, and removes the `ActivePrewarm` variable during launch.

### M0 results

These experiments ran on 2026-12-27 and changed the design where noted.

**`URLSession` on Linux cannot be released safely.** Small programs sent HTTPS requests to a loopback server that stayed up throughout. On Swift 6.4.4 the process often crashed when it released or invalidated a session, after every reply had arrived.

| Use | Swift 6.2.4 | Swift 6.4.4 |
|---|---|---|
| One session, kept for the life of the process | 0 of 300 processes crashed | 0 of 300 |
| One session, released after 20 requests | 0 of 300 | 50 of 300 |
| A session for each request, 5 requests | 0 of 100, and 7 of 300 in an earlier run with 20 requests | 100 of 100 |

The first version of this section said that a reused session crashed while it was sending. That was wrong. The test program released the session before it reported its result, and a council reviewer found the mistake. A session kept for the life of a process did not crash.

libo11y still uses libcurl on Linux, for these reasons:

- `URLSession` calls no TLS challenge there, so it cannot use a private CA or a client certificate.
- It buffers the whole body of a refused redirect.
- A `make` handle, a test recorder and a shutdown all have to release a session.

**libcurl has hazards of its own.** A prototype ran every transfer on one thread through the multi interface, on libcurl 7.81, 8.5 and 8.18.

| Hazard | Measured | Rule |
|---|---|---|
| The process exits while the thread is sending over TLS | 114 and 124 of 200 processes crashed | An `atexit` handler stops and joins the thread. 0 of 200 crashed on each |
| A cancelled transfer is waiting for a DNS server that does not answer | The thread stopped for 9.7 seconds | `CURLOPT_QUICK_EXIT` makes it immediate, from libcurl 7.87 |
| The server closes the connection during a large upload | SIGPIPE killed the process on 7.81 | The thread blocks SIGPIPE |
| libo11y stops reading a reply that is too long | libcurl reports a write error for a 200 | libo11y knows that it stopped the reply, and the status decides |
| A request is cancelled before the thread has seen it, or after it finished | The cancellation was lost, or left an entry behind for ever | Each request has one state that both sides change under a lock |
| `http_proxy` or `NO_PROXY` is set | libcurl uses each without being asked, `NO_PROXY` even with an explicit proxy | libo11y always sets both options |
| A proxy accepts the tunnel and drops it | The proxy's 200 looked like the collector's | Only the collector's final status counts |
| A private CA is configured | A server whose CA is only in the system's directory was still trusted | libo11y clears the default CA directory |
| The binary starts libcurl when it is loaded | A host's own libcurl allocator was silently ignored | Setup starts libcurl |
| The thread is slow to end | `pthread_join` passed a 25 ms deadline by 325 ms | The join has a deadline |
| A process forks and the child exits | The child waited 2 seconds for a thread it does not have | The `atexit` handler does nothing in another process |

With these rules the prototype completed 4,000 HTTPS requests on each toolchain without a failure, honoured a private CA and a client certificate, and refused a redirect before its body. Cancellation took 3 ms at most. Thread Sanitizer and Address Sanitizer reported nothing.

**Swift's `Mutex` on Linux** makes Thread Sanitizer report races in correct code. A program that only locked and unlocked it had three reports, and the same program with a pthread mutex had none.

**`URLSession` on macOS.** A private CA works through the session delegate. The delegate is asked for a client certificate, and no public API makes an identity from PEM files, so libo11y does not support one there. A refused redirect is cancelled in its callback, before the session reads the body. M3 found three more things. The session reports text that is not HTTP as a reply with status 200. It passes a status on only with the first byte of the body, and keeps a short reply without a known content type back until it is complete. It does not repeat a POST that was lost on a kept connection.

**Taps, on an iOS 27 simulator.** The observer saw each touch before the app's own handler ran, for SwiftUI buttons, tap gestures, a UIKit button and a long press of 0.5 seconds. The margin was 1 to 3 ms. Five taps on a sheet above named views took the sheet's name with the hosting-view rule and a covered view's name without it. A swipe looked like a tap, and a touch on the keyboard reached the observer. The rules under Taps cover both.

**Frames, on the same simulator.** The first display link callback came after `onAppear`. An 800 ms block of the main thread counted as one frozen frame. App start times on a simulator include its own start-up and say nothing about a device.

**Not tested yet.** iOS 16, a device, prewarming, two iPad scenes, and matching the hosting view through its view controller instead of a private class name. M9 covers them.

## Decisions

- **S-D1. One repository.** Swift ships from this repository with a root `Package.swift`. There is no mirror repository. This settles the open risk in the family design.
- **S-D2. libo11y owns the pipeline.** Context, spans, metrics, log records, processors, OTLP encoding and transport are libo11y code. The core does not depend on opentelemetry-swift or swift-protobuf. The data model, OTLP and the `OTEL_*` variables follow the OpenTelemetry specification.
- **S-D3. Bridges for other APIs.** Two optional products route existing instrumentation into libo11y. One implements `OpenTelemetryApi`. The other implements swift-distributed-tracing and swift-metrics, which Swift server libraries use. Each sits behind a package trait that is off by default.
- **S-D4. Core on Apple and Linux, RUM on iOS and iPadOS.** CI builds and tests the core on both from the first milestone.
- **S-D5. Minimum versions.** Swift 6.2.4, which the manifest declares, iOS 16 and macOS 13, in the Swift 6 language mode. Native crash and hang reports need iOS 17, and the README says so.
- **S-D6. The application owns every process-wide bootstrap.** swift-log is the logging front door. `LoggingSystem`, `MetricsSystem` and `InstrumentationSystem` stop the process on a second bootstrap, and a library cannot know whether the host already did one. libo11y provides the handler or factory and never calls `bootstrap`.
- **S-D7. OTLP over HTTP with protobuf only.** `grpc` and `http/json` fail setup with `unsupportedProtocol`.
- **S-D8. No method swizzling in 0.1.0.** RUM records what the application instruments through libo11y's own types, and observes touches with a gesture recogniser. Requests made by a third-party SDK on its own session are not recorded.
- **S-D9. MetricKit is the only source of native crashes.** There is no signal handler and no Objective-C exception handler, so one crash is never counted twice.
- **S-D10. No server framework package in 0.1.0.** `Libo11yHTTP` is framework-neutral. The Hummingbird adapter lives in the example. Hummingbird and Vapor packages follow in a later release.
- **S-D11. The examples are the first consumer.** Swift gets a version of every example the other languages have.
- **S-D12. libcurl on Linux.** M0 results gives the reasons and the rules. Apple platforms use `URLSession`. The ready-made HTTP client is for Apple platforms only.

## Package layout

| Product | Contents | Platforms | Dependencies |
|---|---|---|---|
| `Libo11y` | The core described below | Apple, Linux | swift-log and the system zlib, plus the system libcurl on Linux |
| `Libo11yHTTP` | HTTP server and client instrumentation for any framework | Apple, Linux | none |
| `Libo11yRegistry` | The YAML application registry reader | Apple, Linux | none |
| `Libo11yRUM` | RUM for UIKit and SwiftUI, with a small C target that reads process start state | iOS, iPadOS | none |
| `Libo11yTesting` | Recorder, assertions, OTLP/HTTP receiver | Apple, Linux | none |
| `Libo11yOpenTelemetry` | The `OpenTelemetryApi` bridge, trait `OpenTelemetryBridge` | Apple, Linux | opentelemetry-swift, API only. SwiftPM also resolves swift-protobuf and swift-atomics, and needs swift-log 1.17.2 |
| `Libo11ySwiftServer` | The swift-distributed-tracing and swift-metrics bridge, trait `SwiftServerBridge` | Apple, Linux | swift-distributed-tracing, swift-metrics |

```mermaid
flowchart TB
  APP[application] --> CORE[Libo11y]
  APP --> RUM[Libo11yRUM]
  APP --> HTTP[Libo11yHTTP]
  APP --> REG[Libo11yRegistry]
  APP --> OTELB[Libo11yOpenTelemetry]
  APP --> SRVB[Libo11ySwiftServer]
  RUM --> ENG[RUM engine, internal]
  ENG --> CORE
  HTTP --> CORE
  OTELB --> CORE
  SRVB --> CORE
  TEST[Libo11yTesting] --> CORE
  REG --> POL[policy and registry rules, internal]
  CORE --> POL
  POL --> SPEC[Libo11ySpec, generated]
```

An arrow points from a module to one it depends on. The specification and policy modules are not products. `Libo11y` and `Libo11yRegistry` re-export them, so an application that imports either also gets `Spec`, `AppRegistry` and `PIIMode`. The RUM engine has no UIKit code, so its tests run on Linux. The UIKit, SwiftUI and MetricKit files are inside `#if os(iOS)`, so `swift build` at the root works on every platform. RUM calls a function in the C target, so the linker cannot remove it.

With its trait off, a bridge product contains stand-ins for its entry points, marked unavailable with a message that names the trait.

On Linux the core needs libcurl with TLS and an asynchronous resolver, and zlib. Building needs `libcurl4-openssl-dev` and `zlib1g-dev`, or `libcurl-devel` and `zlib-devel`, and a missing header stops the build with a message that names them. Running needs the libcurl library, `libcurl4` on Debian and Ubuntu. The official `swift` images and their `slim` variants have what each step needs, but a plain Ubuntu image has no libcurl, and only programs that use `FoundationNetworking` needed it before. The GnuTLS build of libcurl is not supported, because `FoundationNetworking` loads the OpenSSL one. The README covers SwiftPM, Xcode 26.4 and later, and a local wrapper package for earlier Xcode versions.

Sources are in `swift/Sources/`, tests in `swift/Tests/` and examples in `swift/examples/`. Each example is its own package, so its dependencies never reach a consumer. The root `.gitignore` gains `.build/`, `.swiftpm/` and the root `Package.resolved`. CI tests with the lowest and the highest versions that the manifest allows.

## Core

### Setup and handle

`Libo11y.setup(_:)` builds the pipeline, runs the startup canary and then makes the handle the process default. A second call throws `alreadySetup`. `Libo11y.make(_:)` builds a handle without a process default or a canary. Both throw `Libo11yError`, whose cases match Go's errors and messages. Both return a `Telemetry`, a `Sendable` final class. The other types nest in it, such as `Telemetry.Span`, because `Swift.Span` and `OpenTelemetryApi` have the same names. The type `Libo11y` hides the module of that name, so it has aliases for the types that other modules also have. Calls on the hot path never throw and never trap. An application that must run without telemetry goes on with `Telemetry.inert` when setup throws. That handle only writes logs to the console.

State is guarded by one internal lock type, which wraps `OSAllocatedUnfairLock` on Apple platforms and a pthread mutex on Linux. Swift's own `Mutex` needs iOS 18, and Thread Sanitizer does not understand it on Linux.

### Recording gate

Every handle has a recording gate. On a server handle it is always open. On a RUM handle it is open while consent is granted, and it covers every leg. Two other switches are separate from the gate, and neither retires a token or clears a queue.

- **`OTEL_SDK_DISABLED=true`** stops spans, metrics and OTLP. An inbound trace is still read and still passed on: the HTTP clients inject the inbound trace and baggage under the usual destination rules, so a disabled service does not cut a trace in two. With no inbound trace there is no `traceparent` to send. Records, the console leg and extra sinks keep working and stay correlated. Go does the same. A RUM handle never reads this variable.
- **Remote configuration with `enabled: false`** stops the RUM collectors and header injection. It first ends the open view, whose summary is sent, because consent still holds.

Opening the gate creates a new recording token. Closing it retires that token.

- Work that starts while the gate is closed gets no token and never records, even if the gate opens before it ends.
- A span, record, measurement or request keeps the token it started with. The pipeline checks the token under the lock that commits the work: in an instrument, in a queue, before a file is written and before each send. Work with a retired token is discarded.
- The task-local context holds a token. If the token is retired, the context reads as empty, so a suspended task cannot pass an old trace, baggage or session into a new grant.
- A value that the application keeps, a `SpanContext`, a `Baggage` or a `Record`, remembers the token it came from. Under a later grant it is no parent, no link and no baggage, and the record takes nothing more. When a second handle takes it over, it depends on the tokens of both, and so does all that the second handle records from it, until it is sent: a child span, a log record that names the span, and a span with a link to it. An open span only loses such a link. A value read from a header or built by the application has no token and always counts.
- An open span forgets what it holds when its token is retired, and `isRecording` is false from then on.
- Closing the gate clears series, observable baselines, exemplars and queues, and cancels sends.
- On a RUM handle, an observable counter series without a baseline only sets one, and that value is never exported. This covers the first value after a grant, a series that appears late, one that stops and comes back, and a callback that was stuck. The cost is the first value of a new series. An observable up-down counter reports a level, so a RUM handle refuses it like a gauge.
- What an observable callback reports belongs to the token its collection started with. Everything else that the callback records does too, with other instruments, spans or logs, and nothing of it starts again under a later grant. That holds in tasks that the callback starts and in closures from `wrap`. A detached task or a plain closure on another queue is work of its own, as everywhere. When a collection stops waiting for a callback, or its grant ends, what the callback has reported is forgotten at once, and it can report no more.
- An exemplar names a span only when that span depends on no other handle's token. Otherwise it could outlive the grant of the span.
- While the gate is closed, or remote configuration has `enabled: false`, the HTTP client injects nothing and removes propagation headers.

Closing the gate cannot recall bytes that a server already received. No new send starts, and a late reply changes nothing.

### Environment

`Options.environment` is `.process`, `.values([String: String])` or `.hermetic`. libo11y reads each `OTEL_*` variable itself. Options win over the environment, except that `OTEL_SDK_DISABLED=true` turns every export off. `Libo11yRUM.setup` takes an explicit endpoint and uses `.hermetic` for the rest, because the operator of an iOS app does not control its process environment.

The exporter variables accept `otlp` and `none`, and any other name fails setup. Server handles default to cumulative temporality and honour `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` with the rules in SPEC.md section 6. `OTEL_PROPAGATORS` is read, and an unknown name fails setup.

### Context

The active span, baggage, record and force-emit marker live in one task-local value. `withSpan` runs a closure with a span active and keeps the caller's actor isolation, using `nonisolated(nonsending)`. `startSpan` returns a span that is not active, for callback code. There is no call that sets the active span without a closure, because Swift cannot scope one safely across `await`. A task-local value does not follow a `DispatchQueue`, so `telemetry.wrap` returns a closure that carries it into a queue. It is a method of the handle because the handle decides where its context lives, and it carries the context of that handle only. Any other handle has the context of the caller. `withPropagation` changes only what the propagation has, as in Go, so a request without headers does not end the current trace.

This works the same from `setup`, `make` and the recorder, and no handle depends on a process global.

### Traces

libo11y implements the four standard samplers and the parent-based form, span limits, events, links, status and exception recording. A batch processor keeps finished spans in a bounded queue and counts what it drops. The policy runs once, before a span enters the queue or reaches an injected processor. On every signal it also bounds an attribute to 16 levels and 2,048 nodes, which are maps, arrays and members of maps. The length limit comes after it, so a PII token stands for the whole value and is the same on every signal. A token that does not fit is left out and counted, never cut. An attribute replacer runs before the policy, so the token is that of the value it leaves, also when it leaves less than 2,048 nodes of a larger one. A span that ends with an error keeps an error status that the application set, and its own text with it. A span reads the time of day once and then counts on a clock that nobody sets. A child uses the clock of its active parent, so it always lies inside it.

### Logs

The `LogHandler` reads the task-local context when a record is emitted. It has a console leg, an OTLP leg and any extra sinks. The attribute replacer runs first, never sees a key that libo11y writes and cannot make one, and then the policy classifies the record once for all legs, so `hash` mode never hashes a token again and a violation counts once. Nested `MetadataValue` dictionaries and arrays are judged by their dotted key, with Go's depth and node limits. The force-emit marker bypasses level gates. A logger asks its handler for the level at every call, so inside `telemetry.withForcedLogs` every level passes. `telemetry.event` has no level gate at all.

The console leg writes Go's JSON line format to standard output on macOS and Linux. Attributes follow in key order, because swift-log keeps no other. libo11y needs swift-log 1.12, the first version that can log an error, and it adds `error.type` and the exception attributes to such a record. On iOS it is off by default and writes to the unified log when enabled. A closed pipe never stops the program. A dispatch queue writes the lines, because no call can write to a shared pipe without the risk of waiting for ever, and no caller waits longer than 100 ms. At first a caller waits for its own line. Once that has taken too long, callers only add their lines to a backlog, until it is empty. When the backlog has 1 MiB, a caller waits for room, which slows the program to the speed of the reader. A line that gets no room in time is lost with an error, and while the reader takes nothing at all, that is at once. A line that is lost later goes to the error handler, and one whose grant ends before its turn is not written. Standard output and standard error share the queue when they are one file, so their lines do not mix. This costs about 10 µs for each line on an idle machine, and more where the threads compete for a processor.

### Metrics

libo11y implements counters, up-down counters, histograms with explicit buckets, gauges and their observable forms. Exponential histograms are not in 0.1.0.

- One lock per instrument covers a whole recording or the whole reading of its state, so a value cannot reach the wrong series.
- Each reader has its own aggregation state and temporality, keyed by scope and instrument identity. Building an instrument twice returns the same state.
- An instrument that no view matches uses the default aggregation. A matching view replaces the default. A histogram can name its own buckets, and a view wins over them. Those of the first call count, and others are reported. A view that cannot work is reported, and the instrument keeps what the view would have changed.
- Names of instruments are compared without their case, as OpenTelemetry says. The first spelling counts and another spelling gets a warning. Two different instruments with one name both export and are reported. A name that OpenTelemetry does not allow is reported, and the instrument measures nothing.
- A sum takes only finite numbers, and a counter none below zero. What it does not take is reported once for each instrument.
- A total has the time at which its instrument was made as its start. The totals of an observable instrument have one for each series: a series that its callbacks left out for a while begins again at the collection before it came back.
- All changes of an instrument begin at its last collection, as OpenTelemetry asks. The change after a callback that did not answer in time covers more than that, because its baseline is older.
- A histogram has a sum only when none of its values is below zero, and one of a level never has, as OpenTelemetry asks. The sum that a view makes of a histogram is not monotonic for the same reason.
- For each measurement the policy runs first, then the view's attribute filter, then the series limit. A stream holds 2000 series for each reader, plus one overflow series with `otel.metric.overflow=true`. Go counts the overflow series among its 2000, and PARITY.md records the difference. Delta collection resets the count. Two sets of attributes are one series when a receiver would get the same bytes for them.
- When a callback reports one attribute set twice in a collection, counters and up-down counters add the values and gauges keep the last one.
- Only callbacks that return in time and are still registered contribute to a collection. When several callbacks report a cumulative metric or gauge, each keeps up to 2000 series in the same order by encoded attributes. The reader uses that order to select 2000 from their union. This keeps a series together even if one callback overflows. A gauge takes the last observation in callback registration order. An application series labelled only `otel.metric.overflow=true` counts against the limit and shares one output point with any overflow.
- A delta observable counter calculates the change for each source series before the policy or a view merges series. It identifies each source by a hash of its attributes. A lower value counts as a restart from zero. Go reports a negative change there, and PARITY.md records the difference. The reader adds repeated readings and replacement totals exactly, including for `Double`, so a different order cannot cause a restart. Only the exported change is rounded or limited.
- Each callback can report 2000 source series per collection. The reader reports and skips any excess. Its 4000 baseline slots per callback also hold earlier values and hashes of skipped sources whose values are unknown. A returning series continues from its last known value. If one contribution to a replacement total is unknown, all its replacements establish their baselines together. Known changes from continuing callbacks still count. A complete report drops baselines for absent series. A callback that did not finish changes no baseline.
- On a server, callbacks that replace cancelled ones before the next complete collection continue their series. The reader compares the combined old and new totals for each such series before limiting the exported change. If a callback misses the collection or a truncated report could omit part of a replacement total, that comparison waits. Other series still report their changes.
- A complete collection ends any unreplaced contributions cancelled before it began. Cancellations during the collection carry over to the next one, even for the same series. Together they share a limit of 4000 distinct baselines per instrument and reader. If part of a total was forgotten, the first new value only sets a baseline. On a handle that requires consent, each new callback starts with a fresh baseline.
- A sum that would overflow stays at the largest number and is reported to the error handler, once for each instrument.
- Exemplars use the aligned histogram and fixed-size reservoirs and are kept when they have no attributes. A fixed-size one has as many places as the machine has processors, and eight at most. The default filter is trace-based, and `OTEL_METRICS_EXEMPLAR_FILTER` or an option changes it. Observable instruments have no exemplars, because a callback runs in no span.
- PII attributes are dropped in `drop` and `hash` mode and kept in explicit `allow` mode, as SPEC.md section 5 requires.

Observable callbacks are `@Sendable`. Each runs on a dispatch queue of its own with no libo11y lock held, so a callback may record other metrics. A collection waits for them for 2 seconds, and for half of the time that a flush has left when that is less. If one does not return, the collection continues without it, the flush and the error handler hear of it, and it is not called again until it returns.

The metrics are collected and exported every 60 seconds, or at `OTEL_METRIC_EXPORT_INTERVAL`, and in every flush. While an export is on its way the interval does nothing: the metrics go on counting, so nothing piles up behind a slow collector and no change is lost. One collection goes out as one request, or as several when it has more than 512 metrics.

Process metrics are on by default on macOS and Linux. They have the names of OpenTelemetry's conventions and are those of the Zig library. There are none on iOS, because a gateway takes no levels from a RUM handle, and all but the processor time are levels.

The violations of the specification are the metric `o11y.schema.violations`. A flush without time that finds only this or process metrics to send does not count that as a failure.

### Export

libo11y encodes OTLP protobuf itself. The encoder writes the message types that libo11y sends and nothing else, and stamps the resource schema URL on every signal. Spans and events have libo11y's own scope, and the records of a logger have its label as their scope. A request is compressed with gzip unless `OTEL_EXPORTER_OTLP_COMPRESSION=none`, with zlib on every platform, which Apple's SDKs include.

The settings come from the `OTEL_EXPORTER_OTLP_*` variables, where the variable of a signal wins over the general one. `Options.environment` can give them in code.

- The default endpoint is `http://localhost:4318`, as OpenTelemetry specifies. A general endpoint gets `/v1/traces`, `/v1/metrics` or `/v1/logs` added to its path, and one of a signal is used as it is. The query stays, because some collectors take their key there.
- Setup fails for an endpoint that is no `http` or `https` URL, another protocol, a certificate or key file with nothing usable in it, for which libo11y asks the OpenSSL that libcurl uses, and half a client certificate. A timeout, compression or header that makes no sense is reported and left out. No message shows a password, a query or the value of a header. The text of a collector that repeats one of them is not shown either.
- User information in an endpoint is not sent, which is reported. Nobody can replace the headers that belong to the request itself.

The transport uses a `URLSession` on Apple platforms and libcurl on Linux. libo11y owns it and never instruments it. It has no cookies, cache or stored credentials, sends a fixed user agent and refuses every redirect. A 3xx reply is a permanent failure.

It parses and keeps at most 64 KiB of an OTLP reply and stops a longer one. When libo11y stopped the reply, the collector's status decides the result, so a 200 that was cut short is a success with an unknown partial-success count and is not sent again. A final 2xx whose connection drops during the reply is the same, and so is one whose rest does not come in time. The status is the collector's final one, never a 1xx or a proxy's answer to `CONNECT`. Without one, the transfer failed and is retried. On Apple platforms a status without the first byte of a promised body is not known, so such a batch is sent again.

A request that is lost on a kept connection, which the server has just closed, is sent again at once on a new one. libcurl does that itself, and libo11y does it on Apple platforms. An answer that is not HTTP is a failure on both.

A gate that closes ends a request that is on its way, and also a wait for the next try. The token tells every exporter that has an item with it, so this also holds for the gate of another handle. The transports ask again at the moment when a request starts, and libcurl asks before the request and before each part of its body. A libcurl before 7.80, such as that of RHEL 9, asks only before each part. They also ask whether there is time left, because other requests can hold one up. What is left of the batch goes out again without the rest, unless the collector had already given its status.

A collector can take a request and reject some of its items. That is a failure in the report and for the error handler, and nothing is sent again. A warning without a rejected item goes only to the error handler.

A configured CA file replaces the system's roots on every platform. Without one, libcurl's own defaults stay as they are.

On Linux:

- Setup calls `curl_global_init` once for the process. Loading the binary does not, because a host may start libcurl itself with its own allocator. libo11y never calls `curl_global_cleanup`, because the host may share libcurl. A host that gives libcurl its own allocator starts libcurl first and then sets up libo11y. Setup throws a typed error if libcurl has no TLS or a resolver that blocks.
- A libcurl before 7.86 may start only while the process has one thread. Ubuntu 22.04 and RHEL 9 have such a version. libo11y tells the version from a function that 7.86 added, because even asking libcurl for its version is not safe before it has started. There, an application calls `Libo11y.prepare()` first in `main`. If setup finds that libcurl has not started and the process has more threads, it throws a typed error that names this call and leaves libcurl alone. CI runs every Linux check on Ubuntu 22.04 too.
- Each handle has one transfer thread that owns every libcurl object, or one for each signal where libcurl refuses `CURLOPT_QUICK_EXIT`. libo11y asks the loaded library, not the headers it was built with. Other threads only add to its queue and wake it. A request's memory stays alive until the thread has removed the transfer. The thread blocks SIGPIPE.
- `shutdown` stops and joins the thread by its deadline. An `atexit` handler, registered after libcurl's own setup, stops and joins the threads of handles that were not shut down, and waits 2 seconds at most. Both really join it, because OpenSSL frees memory while the thread ends, after its loop has finished. The join is `pthread_timedjoin_np`, or `pthread_clockjoin_np` with a monotonic clock where glibc has it, so it keeps the caller's deadline. For `await shutdown` it runs on a thread that libo11y owns, never on one of Swift's cooperative threads. Only the blocking form and the `atexit` handler join on their own thread. One caller joins, and others wait for the same end by their own deadlines. If a thread has not ended by the deadline, shutdown reports it, the thread still owns its transfers, and a later handle or the `atexit` handler joins it. Dropping a handle without `shutdown` only tells the thread to stop and never waits.
- The `atexit` handler does nothing in a process other than the one that registered it.
- libcurl has `CURLOPT_QUICK_EXIT` from 7.87. On older versions a DNS server that does not answer can hold one signal's thread for about 10 seconds after a cancellation. Callers still return by their deadline, and the other signals carry on.
- The proxy and the no-proxy list come from the handle's own environment, and libo11y always sets both. A hermetic handle has none, and a handle with explicit values uses only those. 
- A process that forks without calling `exec` cannot use its handle in the child. The README says so.

It follows the shared retry profiles in DESIGN.md: the native server profile for a server handle, and the mobile profile with strict `Retry-After` for RUM. Both retry 408, 429, 502, 503 and 504 and network errors with jittered backoff inside the export deadline. Partial success is reported and not retried.

The server profile is that of OpenTelemetry's Go exporter: 5 seconds at first, one and a half times as long each time, at most 30 seconds, and up to a half more or less. The whole export, with every try, has 10 seconds unless `OTEL_EXPORTER_OTLP_TIMEOUT` changes that, because OpenTelemetry defines it as the time for a batch. Go gives each try that long, and 30 seconds to the whole export through `OTEL_BSP_EXPORT_TIMEOUT` and `OTEL_BLRP_EXPORT_TIMEOUT`, which libo11y does not read, and neither `OTEL_METRIC_EXPORT_TIMEOUT`. So here a collector that never answers costs one batch and not three times as long, and PARITY.md records the difference. When the next try would come after the deadline, the export fails at once with what went wrong. `Retry-After` can only make a wait longer.

Linux honours `OTEL_EXPORTER_OTLP_CERTIFICATE` and the client certificate variables. Apple platforms honour the first. There setup fails with a typed error for a client certificate, because no public API makes an identity from PEM files. It never ignores the variable of an `https` endpoint. A client key with a password is refused, because OpenSSL would ask for it on the terminal.

### Flush and shutdown

`await telemetry.forceFlush(timeout:)` and `await telemetry.shutdown(timeout:)` handle the three signals at the same time under one absolute deadline, 5 seconds by default, and return an `ExportReport`. It has each export that failed until the call was over, by signal: the first five errors that differ and a count of the others. Neither throws, because an application has nothing to do about it. Cancelling the task that waits ends neither, because a program often shuts down when it is cancelled.

- A flush covers everything recorded before the call, including a batch that is already being sent. Overlapping flushes each report on their own boundary.
- Both collect metrics before exporting. When the time runs out before that is done, the report says so, also when another collection has taken the measurements and not handed them to the exporter yet.
- The caller resumes at the deadline whatever is still running. libo11y does not wait for it in a task group, because a group waits for children that ignore cancellation.
- An export belongs to its processor and has its own timeout. A caller that reaches its deadline stops waiting and does not cancel an export that another caller may be waiting for. If the export succeeds later, its batch is still marked as sent.
- The shutdown deadline cancels every request and retry wait. The exporters get it a tenth earlier, and at most 100 ms, so the report can say what went wrong and not only that time ran out. What is still in the queue then is forgotten. A retry wait ends when shutdown begins, or at the time that the collector asked for. Each processor or callback may have one stuck operation. One that can block runs on a queue of its own, so it holds up neither the caller nor another signal.
- Shutdown runs once, and later callers get the same report or their own timeout. The final callbacks and their views may record measurements. Each exporting reader stops accepting measurements before its own final snapshot of synchronous instruments, even when the gate is closed. That snapshot uses the current grant. Callbacks keep the grant they started with. Recording ends for the handle before the final report becomes visible and no later than the original shutdown deadline. Releasing callbacks happens after the report becomes available because the objects they hold may call shutdown themselves.
- When a signal fails, shutdown emits `o11y.telemetry.dropped` to the console and the extra sinks. The export of logs has ended by then, as in Go.
- After that it drains the console, whose queue can hold lines that nobody has read yet, ends the export threads and waits until the error handler has heard of every failure.
- A handle that is released without a shutdown stops at once and reports how many items are lost.
- `Libo11y.current` stays the handle that was shut down, so its loggers go on writing to the console, and `setup` may then replace it.

`forceFlushAndWait` and `shutdownAndWait` block the caller's thread, for programs without an async `main`. The compiler refuses them in asynchronous code.

`shutdownOnSignals()` exists on macOS and Linux. It waits for SIGINT or SIGTERM with a signal handler that writes to a pipe. A signal source of Dispatch is not enough: it hears of a signal before a thread has taken it, and giving the signal back then ended the process in tests. The handler itself lets its signal do again what it did before, so the same signal ends a program the second time, however busy that is, unless the host has set a handler meanwhile. The other signals follow when the shutdown begins. In a forked child a signal does what it did before from the first one on.

### HTTP client

On Apple platforms, `telemetry.httpClient(configuration:delegate:)` creates a `URLSession` that libo11y owns. The application makes requests through its `data`, `upload` and `download` methods. They create client spans, record `http.client.request.duration` and inject context only for allowed destinations. A server handle allows every destination by default, as Go does. A RUM handle allows none until the application lists them, as React Native does. A request to any other destination loses the configured propagation headers.

- libo11y copies the configuration and removes propagation headers from its additional headers, whatever their case.
- It creates each task and registers it before starting it, so a redirect finds the span and token it belongs to.
- The session delegate checks the request that will actually follow a redirect, after the application's callback has changed it.
- A background configuration is refused with a typed error, because redirects cannot be checked there.
- `shutdown` stops the instrumentation and leaves the session working, because the application's own requests use it. They then pass through without spans or propagation headers.
- Only `invalidate()` ends the session. It shares a lock with task creation, and later calls throw a typed error.
- User information and fragments are removed from a URL before it is recorded. On a RUM handle the query is removed too, except for parameters the application allows.

A native delegate method receives the `URLSession` itself, so an application could invalidate the session behind libo11y's lock. The delegate parameter is therefore libo11y's own protocol. It has callbacks for TLS challenges, redirects, progress and metrics, and none of them receives the session.

One decision covers both platforms and every redirect: libo11y injects context only when the gate is open, the destination is allowed and no ignored URL matches. Otherwise it removes the propagation headers.

On Linux there is no ready-made client. Linux servers mostly use AsyncHTTPClient, and a `URLSession` cannot be released safely there. `Libo11yHTTP` has the client side for any library:

- `begin` takes the method, URL and headers, applies the decision above, and returns a scope with the headers to send.
- `redirect` takes the next URL and headers, applies the decision again, and returns the headers for that hop.
- `end` records the status or error. The scope records the same span, metric, exemplar and cleaned URL as the Apple client.

AsyncHTTPClient has no callback for a redirect, so the example's adapter turns its redirect handling off and follows them itself, with a limit. PARITY.md records the difference between the platforms.

### HTTP server

`Libo11yHTTP` takes a request's method, path, route and headers and returns a scope that records the response. It has the shared options: public endpoint, ignored paths, filter, `Server-Timing` and the canonical line.

### Bridges

swift-distributed-tracing binds its own task-local value, `ServiceContext`. Each handle has one context carrier, which binds a value for a synchronous or an asynchronous closure. The server bridge gives the handle a carrier that uses `ServiceContext` and nothing else, so both libraries read and bind one value. Another handle in the same process keeps its own. The task-local value holds one context for each handle, so a span of one handle inside a span of another hides neither. The bridge takes the parent from the context it is given, which makes an explicit root, a context extracted from request headers and a stored context work as that library documents. Each stored context names its handle and recording token, and any other handle or a retired token reads it as empty.

The `OpenTelemetryApi` bridge supports closure-based context in both directions. In the Swift 6 language mode the compiler rejects that API's async closures inside an actor, and the README points such code to libo11y's own `withSpan`. Two parts of that API cannot be made safe, so the bridge ignores them, reports each once, and PARITY.md records them: the imperative calls that set the active span, and observable instruments, whose callbacks may be tied to an actor that libo11y cannot see.

### Other contract items

- **Identity.** Setup requires a service name and a valid environment. The migration switch that relaxes this counts each unmet requirement on `o11y.schema.violations`. A missing `service.version` gets the shared fallback.
- **Resource.** The detectors cover the host, process runtime, telemetry SDK and, on Linux, the container ID. Swift packages carry no version control data, so build information comes from an option.
- **Propagation.** W3C trace context and baggage by default, or the application's own propagators. An egress filter for baggage wraps every propagator and detached carrier capture, with an option to set it. libo11y has its own ordered baggage codec, which the detached carrier vectors require.
- **Hashing.** SHA-1 and HMAC-SHA256 come from CryptoKit on Apple platforms and from a small implementation in the core on Linux, checked against the shared vectors. swift-crypto would be downloaded by every iOS app.
- **Records.** A `Record` is a locked reference in the task-local context, so child tasks add to the same wide event. It belongs to the handle and the grant that made it, and `record.emit(as:)` writes it.
- **Effective configuration.** `telemetry.effectiveConfiguration` returns the values the canary reports.
- **Redaction.** `Secret` and `Masked` are value types. A `@Redacted` macro is out of scope for 0.1.0, because it would add swift-syntax to every consumer's build.
- **Application registry.** `Libo11yRegistry` ports the Zig YAML reader, about 2,700 lines, which follows yaml.v3. M1 compared it with Go on 1.2 million files with random edits. Swift refuses some files that Go accepts or names differently: one with a character YAML does not allow after the point where Go stopped, one that crashes Go's parser, a second byte order mark, `!!binary` data that is not UTF-8 text, and one where aliases or tag prefixes add more than a mebibyte of text. A list of broken rules also ends after a mebibyte, because each message can repeat a long name. An `AppRegistry` can also be declared in code, and the same rules validate it.
- **Command line.** There is no Swift command for `registry check`. The Go command validates the same files. PARITY.md records this.

## RUM

`Libo11yRUM.setup(_:)` returns a handle with `telemetry` and `rum`. The names of options and collectors match `@libo11y/rum-react-native` where the concept is the same.

| Part | Behaviour |
|---|---|
| Session | Ends after 15 minutes without activity or after 4 hours, and survives a relaunch inside those limits |
| Sampling | The shared FNV-1a hash of `session.id` |
| Retention | Detail for a session not yet kept is held on disk, up to 2 MiB and 15 minutes. An error or frustration signal keeps the session and sends it |
| View summary | Delta counts, visible time and vitals for every consented session, sent when a view closes, when the app enters the background and at shutdown |
| Remote configuration | The gateway's document, applied inside limits set in code, with the version continuity RUM.md defines |
| `screens()` | A SwiftUI `.rumScreen("rooms")` modifier, a UIKit protocol and `rum.startView(name:)` |
| `taps()` | Taps and long presses, with rage and error signals |
| `requests()` | Spans for requests made through `telemetry.httpClient`, with the session and view |
| `errors()` | `rum.recordError`, failed requests, and MetricKit crashes and hangs |
| `appStart()` | The `app_load` span and the app start vital |
| `vitals()` | Time to initial display, and slow and frozen frames |

View and action spans follow the timing and link rules in SPEC.md section 6, including the 100 ms idle rule and the 10 second caps. The core has a package-internal hook through which RUM supplies a parent, a session and a view to a request and learns when it starts and ends. A request with no active span becomes a child of the open action, as RUM.md defines for the browser. `rum.withAction` gives an exact parent where that matters.

### Views and scenes

Every summary, tap, request and error needs to know its view.

- Each scene has its own stack of screens. Closing the top screen starts a new view of the one below it.
- A tap belongs to the scene it happened in. Anything else uses the most recently active scene, and a request falls back only to an open action in that scene. Visible time and frames are measured for each scene.
- Before the first screen appears, the view is named `app`. The first screen renames that view, so a launch counts as one view, as in React Native.
- When a session ends while a screen is open, the new session starts a new view with the same name, already rendered, at sequence 0. The browser client does the same.
- A request, a span or a view-scoped event gets `session.id` and `o11y.rum.view.id` together or not at all, because the gateway drops a span with only the first. The session start and end events leave out the view ID and keep their other required attributes, which for the end event includes `o11y.rum.session.retained`. Metrics carry neither ID.

### Consent

Consent is `pending`, `granted` or `denied`. The application passes it at every launch, and libo11y does not store it.

- While consent is pending there is no canary, session, metric collection, header injection or configuration request, and nothing is written. The canary runs at the first grant.
- App start is the one exception. Before consent libo11y keeps in memory the times of the process start, the first scene connection and the first frame, and whether the process was prewarmed or started in the background. If consent is granted in that process, it records `app_load` when the first view starts, with that view's ID.
- A view that is open at the first grant starts then. It has no time to initial display.
- Starting with `denied`, or revoking, deletes every file libo11y wrote, including those from an earlier launch. A cleanup marker is written first. File writes and cleanup run on one serial queue, so a late write cannot restore a file.
- A grant during cleanup never blocks the caller. It takes effect when the cleanup succeeds. A failed cleanup is retried, and recording stays off until one succeeds.
- `telemetry` and `rum` share the gate, so application logs, metrics and spans follow consent as well.

One case needs the application's help. A revoke can happen when nothing can be written, such as before the first unlock after a restart. If the process ends before the cleanup, the next launch finds valid files and no sign of the revoke.

- `await rum.revoke()` returns whether the files are deleted or the deletion is still pending.
- An application can pass `consentRevision`, a number it changes on every revoke. libo11y stamps it on stored data and deletes data with a different one. An application that passes it has no gap.
- Without it, the README says that a revoke is complete only when `revoke` reports the files deleted.

### Storage and delivery

Files are in Application Support under `libo11y-rum/`, separate from the React Native module's directory. They are excluded from backup and use `completeUntilFirstUserAuthentication` protection. Before the first unlock after a restart they cannot be read. libo11y treats that as unknown state, waits, and does not start a new session or assume consent.

Each record takes its session and view when it is created. Before batching, libo11y separates records by session and by kind, so one batch never mixes two sessions or puts a summary with detail.

There are two queues on disk.

| Queue | Holds | Limits |
|---|---|---|
| Retention | Detail for sessions that are not kept | 2 MiB, 15 minutes |
| Delivery | Summaries, detail for kept sessions, and application metrics | 2 MiB, 500 batches, 24 hours, as in React Native |

- A full delivery queue drops the oldest detail first and summaries last, because the derived metrics count every consented session. libo11y counts and reports what it drops.
- A batch is at most 512 KiB compressed and 5 MiB uncompressed, the gateway's defaults. A 413 splits it once. Any other permanent refusal drops the batch and reports it.
- One atomic file replacement stores a summary's batch together with the view's next sequence number. After a crash both are present or neither is. Keeping a session and acknowledging a crash report work the same way.
- A new view always starts at sequence 0, because the gateway counts views there.

The app flushes when it enters the background, inside a background task. If iOS refuses the task or ends it early, the batches stay on disk for the next launch or foreground. Delivery is at least once. If the gateway accepts a batch and the reply is lost, the retry counts its summaries twice, as in the browser client.

### Wire contract

- The host, process, container and `service.instance.id` detectors are off on a RUM handle. The gateway removes those attributes, and React Native does not send them.
- The resource has `o11y.rum.platform` as `ios`, `os.name` as `ios`, and `o11y.rum.device.class` as `mobile` or `tablet`. The gateway works these out only for browsers.
- The user agent is fixed as `libo11y-swift/<version>`. The system default starts with the app's name, and the gateway labels a name that contains "bot" or "spider" as a bot.
- Every request carries `sent_at`, set again on each attempt, and `client_token` when configured.
- The remote configuration request uses the same isolated session as export, with its own reply limit of 2 MiB, because the gateway serves documents of up to 1 MiB. If a document is too large or invalid, the last good one stays in force and libo11y reports it.
- Application metrics use delta temporality for every instrument. libo11y does not send gauges, observable up-down counters, `o11y.*` metrics or overflow series from a RUM handle. The gateway refuses the first and third and removes the marker from the last, and a level sent as changes from an unknown start would be wrong. It reports each once through the error handler. It applies the gateway's other fixed limits too, which are the rules in `go/o11yrum/appmetrics.go`. M8 tests each limit against a real gateway at its boundary.
- The application's gateway entry needs `allow_missing_origin: true`, and `app_metric_labels` for any metric label it wants to keep that the specification does not already class as bounded or an enum. The README shows both.

### Taps

A custom gesture recogniser on each of the application's windows reads touches. It never delays, cancels or claims them. It ignores keyboard and text input windows, so typing is never recorded. It attaches to every window except those whose class belongs to UIKit and is not `UIWindow` itself, because the keyboard has windows of its own. A tap starts its action when the touch ends. A long press starts its action after 500 ms, while the finger is still down. A touch that became a long press does not become a tap when it ends. A touch that moves more than 10 points, or that iOS cancels, is neither. A handler that accepts a shorter press than 500 ms runs before the action opens, and the README points it to `rum.withAction`.

- **UIKit.** The name is the nearest `o11yName` property.
- **SwiftUI.** `.rumName("open-rooms")` puts an empty, untouchable view behind the control. A tap takes the smallest such view that contains the touch and belongs to the same view controller as the touched view. A sheet and another window each have their own. An overlay or `ZStack` shares its controller with what it covers, so a tap on an unnamed part of one can take the name of a covered control. The README says to name overlays.
- **Privacy.** libo11y does not read `accessibilityLabel` or visible text. It uses an `accessibilityIdentifier` only when the application opts in and the identifier reads as a fixed name. A tap without a name is still recorded, without the attribute.
- **Rage.** Three taps within a second count when they have the same name, or when they have none and are within 44 points of each other.

M0 showed that the action opens before the application's handler. M9 repeats the tests on iOS 16, in scroll views and with two windows, and checks the trace parent of a request sent from a button and from a long press. If it is unreliable there, 0.1.0 ships an explicit `RumButton` and `rum.withAction` for that case, and the design is amended.

### App start and frames

These measurements use the times iOS gives an app. They approximate what a person sees.

App start runs from process start to the first frame of the first scene. There is no app start vital when iOS prewarmed the process, when the process started in the background, when the start took longer than 60 seconds, or when libo11y cannot tell. The `app_load` span then starts when the first scene connects. The C target reads `ActivePrewarm` before iOS removes it.

Time to initial display runs from the start of a view to the first `CADisplayLink` callback after the view's content is committed. SwiftUI's `onAppear` alone does not show that a frame was displayed.

A slow frame takes at least one and a half times its expected interval, which is the display link's `targetTimestamp` minus its `timestamp`. Its `duration` is wrong for a 120 Hz screen that runs at 60 Hz. One missed refresh therefore counts at either rate. A frozen frame takes 700 ms or longer and is not also counted as slow. Measurement stops when the app is inactive and starts again from a new baseline after a pause, a scene change or a change of refresh rate.

### Crashes and hangs

`Libo11yRUM` ports both halves of the React Native implementation: the store in Swift and the matching rules in TypeScript. That covers consent at the time of the crash, the context history, acknowledgement, deduplication, reports about an earlier app version, a hang in the current process and the late view summary. The React Native package keeps its own copy until a later release.

libo11y subscribes to MetricKit and reads its past reports only once consent is granted in the current launch, so nothing is written while consent is pending. The React Native module does the same since #502.

### App Store

`Libo11yRUM` always ships a `PrivacyInfo.xcprivacy` file that declares the data it collects and the listed APIs it uses. The core ships one if it uses a listed API. M9 checks the merged report of an archived example app. The README covers what the application must do itself, including asking for consent and its privacy disclosures.

## Specification and gateway changes

The next specification version, 1.6.0, adds these names with development stability. Android will use the same ones.

| Metric | Type | View summary attribute | Labels beyond `service.name` and `o11y.rum.platform` |
|---|---|---|---|
| `o11y.rum.vital.app_start` | histogram, `s` | `o11y.rum.summary.app_start.value` | view name, rating, device class, country |
| `o11y.rum.vital.ttid` | histogram, `s` | `o11y.rum.summary.ttid.value` | view name, rating, device class, country |
| `o11y.rum.mobile.slow_frames` | counter, `{frame}` | `o11y.rum.summary.slow_frames` | view name |
| `o11y.rum.mobile.frozen_frames` | counter, `{frame}` | `o11y.rum.summary.frozen_frames` | view name |

`o11y.rum.app.prewarmed` is a boolean on the `app_load` span, absent when unknown. Each histogram has one pair of rating thresholds, and both values are existing bucket bounds of the gateway. The specification PR proposes the values with their sources, and its text includes the frame and app start definitions above.

The same milestone changes everything that reads the shared definitions:

- `go/internal/specgen` gets a Swift target, `genswift.go`, in M1. The 1.6.0 output is regenerated for every language, with the API reports of `@libo11y/spec` and `@libo11y/rum`, the agent documents and the copies in `go/o11ymcp`.
- The gateway derives the four metrics, and its vector tests cover mobile cases.
- `conformance/rum-summary` and `conformance/vectors/rum-view-summary-metrics.json` get mobile cases. The summary code and vector test in `ts/packages/rum` accept them, because that test runs every file in the directory.
- The ops pack gets a mobile panel, thresholds and catalogue entries.

A released schema file cannot change, so 1.6.0 is merged before the collectors are built and published after they pass. Until then Swift tests use a gateway built from the checkout. If another language has to release first, 1.6.0 is published with it, and any correction goes into 1.7.0.

An older gateway accepts a summary and silently removes attributes it does not know. The order of release is therefore the schema file, `spec/v1.6.0`, `go/o11yrum`, `ops`, and then the Swift release candidate. The Swift README names the lowest gateway version.

## Examples

| Existing example | Swift version | What it shows |
|---|---|---|
| `go/examples/httpserver`, `rust/examples/httpserver` | `swift/examples/httpserver` | Hummingbird with `/users/{id}`, `/healthz` and `/fanout`, redaction, a canonical line and graceful shutdown |
| `ts/examples/bun-server`, `ts/examples/node-server` | `swift/examples/project-server` | `/projects/{id}`, an instrumented upstream call with AsyncHTTPClient, HTML output and an application registry |
| `c/examples/quickstart.c` | `swift/examples/quickstart` | Setup, a span, a correlated log, a metric with an exemplar, a record and shutdown |
| `ts/fixtures/expo-app` | `swift/examples/ios-app` | The home and rooms screens in SwiftUI and in UIKit, with consent, taps, requests, errors and a gateway endpoint |
| `agents/examples/<language>` | `agents/examples/swift` | The code blocks for the libo11y skill and the `o11ymcp` documentation |

Each example has tests, and CI builds and runs them. The routes, names and attributes match the originals, so the same assertions apply.

## Testing

- Tests are written first, with Swift Testing. XCTest is used only for UI tests.
- The conformance suite covers the instance ID, PII token, endpoint sanitizing, detached carrier, registry and RUM summary cases, each in the milestone that implements it.
- Transport tests run on both platforms against a server with a private CA, a client certificate, a redirect, a 200 and a 503 that are too long, a dropped connection and a reply that never comes, and count the requests the server received. On Apple platforms the client certificate case checks the typed error. On Linux they also cover every hazard in the M0 table: a process that exits normally during a TLS handshake with and without `shutdown`, a DNS server that does not answer, SIGPIPE on libcurl 7.81, both proxy variables, a proxy that drops the tunnel, a server whose CA only the system trusts, a thread that is slow to end, a cancellation on each side of a request's start and end, and a fork. Those run in many short processes, and any crash fails them.
- Encoder tests decode libo11y's bytes with types that swift-protobuf generates from the official OTLP definitions. Only the test target depends on them. They compare every value and allow no unknown field, and cover zero values in optional and one-of fields and negative integers. From M8 on, CI also sends payloads through the real Go gateway, which uses the Collector's decoder.
- Every upstream defect listed above has a test that asserts the correct value in libo11y.
- Metric tests cover 1,999, 2,000 and 2,001 series, a filtering view, a duplicate instrument, two readers and concurrent delta collection, and check exact totals.
- Deadline tests use a server that never replies, a callback and a processor that never return, a callback that records metrics, a callback that misses one collection, and a short flush that joins a longer one.
- Baseline tests run on a RUM handle and on a server handle with delta temporality. They merge two source series with a view and with a dropped attribute, where one appears late, stops, or crosses a revoke.
- A disabled server handle forwards an inbound `traceparent`, sends none without one, and starts a linked root without it.
- Session tests send a start event and an end event for each retention reason to a real gateway and check that it keeps them.
- Gate tests take a span, a counter, an observable counter, a request and a suspended task across pending to granted and across revoked to granted. Others revoke during a send, during a write, and before the first unlock followed by a restart and a new grant.
- Bridge tests cover an explicit root, an extracted parent, a stored context, a linked root, two handles and a retired token, checking logs, parents and exemplars.
- View tests cover a session that ends on an open screen, a closed sheet, two active scenes and a request before the first screen.
- Storage tests stop the process between every pair of durable steps and check counts after a restart. They also read the files and check that no query string or old session is there.
- Wire tests check headers on the first request and after a redirect, with headers from the request, the session configuration and the delegate.
- A hostile-environment test runs in a child process with every `OTEL_*` variable and `TRACEPARENT` set.
- Concurrency tests run under Thread Sanitizer and, in a second run, with actor data-race checks. They call the public API from the main actor, another actor and detached tasks.
- Consumer tests resolve and build a separate package with no trait, each trait and both traits, and link a bridge without its trait.
- UI tests run the iOS example on a simulator against a real gateway with a metric producer, and check the trace shape, the summaries and the derived metrics.
- MetricKit does not deliver reports in a simulator. Tests use recorded payloads and take them through gateway symbolication. A crash and a prewarmed launch on a physical device are manual checks, and are reported as not done until someone runs them.

`make swift-check` runs the format check, the build with warnings as errors, and the tests, with the traits off and then on. A hygiene script rejects writes to the output of the program outside the one file for the console, and `print`, `NSLog`, `fatalError`, `precondition`, `preconditionFailure`, `try!`, `as!` and forced unwraps in shipped code. Linux CI runs it, with the sanitizers, in pinned `swift` images for the lowest and current toolchains and for Ubuntu 22.04. macOS CI also builds for iOS and runs the simulator tests. Development on NixOS uses the same image, capped at a quarter of the cores.

## Delivery

| Milestone | Contents |
|---|---|
| M0 | The root package with its real products, traits and platforms, `make swift-check` and CI. Spikes on TLS options, redirects, the server bridge, tap names and order, app start, first-frame timing and slow frames |
| M1 | The Swift codegen target, `Libo11ySpec`, the policy and registry rules and the YAML reader, with their vectors |
| M2 | Setup, environment, identity, the recording gate, context, traces and logs, with an in-memory exporter. Violations are counted here and exported from M4 |
| M3 | The OTLP encoder, the transport, flush and shutdown, with a test receiver that decodes payloads |
| M4 | Metrics, exemplars, views and process metrics |
| M5 | `Libo11yTesting`, the parity tests, the HTTP client, `Libo11yHTTP`, detached work and process propagation |
| M6 | The two bridges, and the quickstart and two server examples |
| M7 | Specification 1.6.0 with the gateway, TypeScript, conformance and ops changes, merged and not yet published |
| M8 | The RUM engine: consent, sessions, sampling, retention, summaries, remote configuration, storage and delivery |
| M9 | The RUM collectors, crash reports and the iOS example. The schema, `spec/v1.6.0`, `go/o11yrum` and `ops` are published when it passes |
| M10 | The release: the `swift` route, documentation, PARITY columns, agent examples and the o11y.ing site |

M1 to M5 follow in order. M6 follows M5. M7 can start after M1. M8 follows M5 and M7, and can run beside M6. M9 follows M8. M10 comes last.

### Review gate

This design and every milestone go through an adversarial review by three models from different providers before the next dependent milestone starts: Astra 6.3, Claude Opus 5.6 and Gemini Neon.

- Reviewers are read-only and work separately. Each gets the contract documents and the diff, and is asked to find ways the work fails. None sees another's findings in the first round.
- The author checks every finding against the code. A rejected finding is recorded with the reason.
- A milestone passes when all three reviewers score it 9/10 or higher in the same round and no confirmed defect is open.
- If a milestone has not passed after three rounds, or a fix would widen its scope, the owner decides.
- The PR description carries the scores for each round. If a model is unavailable, the milestone waits. No other model replaces it.

## Release

SwiftPM treats the plain tag as the publication, and a published version cannot be taken back. Everything that can fail runs before that tag exists.

1. The release commit moves `SWIFT_RELEASE_VERSION`, the version constant in the core and `swift/CHANGELOG.md` together. `make swift-release-check` verifies them and installs the package from a local clone. `make release-check` includes it.
2. An administrator pushes `swift/vX.Y.Z`. The workflow runs every check on Linux and macOS with read-only permission, and installs the package from GitHub by commit into a new project on both.
3. The administrator runs `scripts/swift-publish.sh X.Y.Z`. It refuses to continue unless the workflow run for the tag `swift/vX.Y.Z` passed on that commit, and then pushes the tag `X.Y.Z` there. If the tag already exists on that commit it does nothing. If it exists elsewhere it fails.
4. The plain tag starts a second job. It checks that both tags point to one commit and that the version and changelog match, installs the exact version from GitHub, and publishes the GitHub Release on `swift/vX.Y.Z` as `libo11y-swift vX.Y.Z`. The release is never marked Latest, and a release candidate is marked as a prerelease. Only the job that creates the release can write. The workflow also has a manual trigger that takes the version, so an administrator can run this job again if it fails or never starts.

`scripts/release-tag.sh` routes the two tags to different jobs and accepts only `X.Y.Z` with an optional prerelease suffix. A tag ruleset lets only administrators create, move or delete `swift/v*` and every root tag that starts with a digit or with `v` and a digit. That covers the short and toolchain-specific forms SwiftPM accepts. Before the release candidate, M10 reads the live ruleset through GitHub's API and tries to push test tags from an account that is not an administrator. The test tags match the protected patterns but are not versions that SwiftPM accepts, such as `0-ruleset-test` and `v0-ruleset-test`, so a wrong ruleset cannot publish one. A bad version is fixed by a new patch version.

`0.1.0-rc.1` goes first and proves the whole path. SwiftPM does not pick a prerelease for `from: "0.1.0"`.

## Out of scope

- Session replay for iOS.
- Automatic recording of requests that do not use libo11y's HTTP client, and automatic UIKit screen names.
- An in-process crash reporter.
- Moving the React Native module onto these packages.
- tvOS, watchOS, visionOS and app extensions.
- Hummingbird and Vapor packages, gRPC, Connect and database instrumentation.
- CocoaPods and Carthage.
- The fully static Linux SDK, and musl in general. The SDK includes libcurl, but linking it needs more system libraries and its own CA lookup. The build stops with a message that says so. Linking only the Swift runtime statically works, and CI checks it.

## Risks

- **An owned pipeline is more code to maintain.** libo11y must follow changes in the OpenTelemetry specification itself. The Zig implementation has the same cost, and the shared conformance vectors, the OTLP decoder tests and the gateway tests check the result.
- **Encoder mistakes.** A wrong field number would be silent at runtime. Two independent decoders check every field libo11y sends.
- **libcurl on Linux.** The C calls are libo11y's own to get right. The C target is small, and its tests run under the sanitizers.
- **Request parents.** A request that a timer starts during a tap becomes a child of that tap, as in the browser client. `rum.withAction` avoids it.
- **Plain tags belong to Swift.** Another package manager that reads plain tags at the repository root would conflict. No other language in the repository does.
- **SwiftUI taps.** SwiftUI does not expose its view tree, so tap names depend on the M0 result.
- **MetricKit.** Apple decides when reports arrive, some crashes may never be reported, and iOS 16 gets none.
- **Prewarming.** Apple does not document `ActivePrewarm`. libo11y reads a missing variable as an ordinary launch and an unexpected value as unknown. If Apple removes the variable, a prewarmed launch that reaches its first frame within 60 seconds would count as a slow start. M9 checks a device for a second signal.
- **Mac capacity.** The development Mac has 11 GB of free disk and 16 GB of memory. Simulator work there runs one at a time, and macOS CI runs the full suite.
