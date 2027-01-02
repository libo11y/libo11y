import Dispatch
import Foundation
import Testing

@testable import Libo11y
@testable import Libo11yPolicy

private final class Sink: Telemetry.LogSink {
  let records = Lock<[Telemetry.LogRecord]>([])
  let onWrite: @Sendable (Telemetry.LogRecord) -> Void

  init(_ onWrite: @escaping @Sendable (Telemetry.LogRecord) -> Void = { _ in }) { self.onWrite = onWrite }

  func write(_ record: Telemetry.LogRecord) {
    records.withLock { $0.append(record) }
    onWrite(record)
  }

  var dropped: [Telemetry.LogRecord] {
    records.withLock { $0.filter { $0.eventName == "o11y.telemetry.dropped" } }
  }
}

/// A handle that exports to `server`.
private func make(
  _ server: TestServer, _ variables: [String: String] = [:], sinks: [Sink] = [], gate: RecordingGate = .alwaysOpen(),
  errors: @escaping @Sendable (any Error) -> Void = { _ in }
) throws -> Telemetry {
  var options = Libo11y.Options(serviceName: "shop", serviceVersion: "1", deploymentEnvironment: .test)
  // Only a flush or a shutdown exports, however slow the machine is.
  let defaults = [
    "OTEL_EXPORTER_OTLP_ENDPOINT": server.url, "OTEL_BSP_SCHEDULE_DELAY": "600000",
    "OTEL_BLRP_SCHEDULE_DELAY": "600000", "OTEL_METRIC_EXPORT_INTERVAL": "600000",
  ]
  options.environment = .values(defaults.merging(variables) { $1 })
  options.writesLogsToConsole = false
  options.collectsProcessMetrics = false
  options.logSinks = sinks
  options.errorHandler = errors
  return try Libo11y.make(options, gate: gate)
}

/// The names of the spans and of the metrics, and the messages of the records, that `server` got.
private func received(_ server: TestServer) throws -> [String] {
  try server.requests.flatMap { request -> [String] in
    let isCompressed = request.header("Content-Encoding") == "gzip"
    let body = isCompressed ? try gunzip(request.body, capacity: 1 << 20) : request.body
    if request.head.hasPrefix("POST /v1/traces ") {
      return try TraceRequest(serializedBytes: body).resourceSpans.flatMap(\.scopeSpans).flatMap(\.spans).map(\.name)
    }
    if request.head.hasPrefix("POST /v1/metrics ") { return try metrics(of: request).map(\.name) }
    try #require(request.head.hasPrefix("POST /v1/logs "))
    return try LogsRequest(serializedBytes: body).resourceLogs.flatMap(\.scopeLogs).flatMap(\.logRecords)
      .map(\.body.stringValue)
  }
}

private func metrics(of request: TestServer.Request) throws -> [Opentelemetry_Proto_Metrics_V1_Metric] {
  let body = request.header("Content-Encoding") == "gzip" ? try gunzip(request.body, capacity: 1 << 20) : request.body
  return try MetricsRequest(serializedBytes: body).resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
}

/// How much longer a request may take. The simulator of a CI machine needs seconds for its first one.
private let slowness: Int = {
  #if os(iOS)
    return 2
  #else
    return 1
  #endif
}()

private func seconds(since start: UInt64) -> Double { Double(Clock.monotonic() - start) / 1e9 }

@Suite(.enabled(if: canExport)) struct FlushTests {
  @Test func exportsSpansAndLogs() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let telemetry = try make(server, ["OTEL_EXPORTER_OTLP_HEADERS": "key=a%20b"])
    telemetry.withSpan("span") { _ in telemetry.event("event") }
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).isComplete)
    #expect(try received(server).sorted() == ["event", "span"])
    #expect(server.requests.allSatisfy { $0.header("key") == "a b" })
    #expect(server.requests.allSatisfy { $0.header("User-Agent") == "libo11y-swift/\(libo11yVersion)" })
    let traces = try #require(server.requests.first { $0.head.hasPrefix("POST /v1/traces") })
    let resource = try TraceRequest(serializedBytes: gunzip(traces.body, capacity: 1 << 20)).resourceSpans.first?
      .resource
    #expect(resource?.attributes.contains { $0.key == "service.name" && $0.value.stringValue == "shop" } == true)

    telemetry.startSpan("last").end()
    #expect(await telemetry.shutdown(timeout: .seconds(60)).isComplete)
    #expect(try received(server).sorted() == ["event", "last", "span"])
    telemetry.startSpan("too late").end()
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).isComplete)
    #expect(await telemetry.shutdown(timeout: .seconds(60)).isComplete)
    #expect(server.requests.count == 3)
  }

  @Test func reportsWhatTheCollectorRefused() async throws {
    let server = try TestServer { _, request in
      [.send(request.head.contains("logs") ? TestServer.reply(200) : TestServer.reply(401, "who are you"))]
    }
    defer { server.stop() }
    let (sink, errors) = (Sink(), Lock<[String]>([]))
    let telemetry = try make(server, sinks: [sink]) { error in errors.withLock { $0.append("\(error)") } }
    telemetry.startSpan("a").end()
    telemetry.event("e")
    let report = await telemetry.shutdown(timeout: .seconds(60))
    #expect(!report.isComplete && report.logs.isEmpty && report.metrics.isEmpty)
    #expect(report.traces as? [Telemetry.ExportError] == [.rejected(status: 401, message: "who are you")])
    #expect(report.description == "traces: the collector answered 401: who are you")
    #expect(errors.withLock { $0 } == ["the collector answered 401: who are you"])
    #expect(
      sink.dropped.map(\.attributes) == [["o11y.signal": "traces", "error.type": "Libo11y.Telemetry.ExportError"]])
    #expect(try !received(server).contains("o11y.telemetry.dropped"), "the export of logs has ended by then")
  }

  /// A flush waits for the logs, and meanwhile a span that came after it fails.
  @Test func reportsEveryFailureDuringTheCall() async throws {
    let answer = DispatchSemaphore(value: 0)
    let server = try TestServer { _, request in
      request.head.contains("logs") ? [.wait(answer), .send(TestServer.reply(200))] : [.send(TestServer.reply(400))]
    }
    defer { server.stop() }
    let errors = Lock(0)
    let telemetry = try make(server, ["OTEL_BSP_MAX_EXPORT_BATCH_SIZE": "1", "OTEL_EXPORTER_OTLP_TIMEOUT": "600000"]) {
      _ in errors.withLock { $0 += 1 }
    }
    telemetry.event("e")
    async let flushed = telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { server.requests.count == 1 }
    telemetry.startSpan("later").end()
    try await eventually { errors.withLock { $0 } == 1 }
    answer.signal()
    let report = await flushed
    #expect(report.traces as? [Telemetry.ExportError] == [.rejected(status: 400, message: "")] && report.logs.isEmpty)
  }

  /// What a new grant records does not wait for a collector that was busy during the one before.
  @Test func aBusyCollectorHoldsNoNewGrantUp() async throws {
    let busy = "HTTP/1.1 503 X\r\nContent-Type: a/b\r\nRetry-After: 500\r\nContent-Length: 100\r\n\r\nabc"
    let server = try TestServer { index, _ in
      index == 0 ? [.send(Array(busy.utf8)), .hang] : [.send(TestServer.reply(200))]
    }
    defer { server.stop() }
    let gate = RecordingGate.closed()
    gate.open()
    let telemetry = try make(
      server, ["OTEL_LOGS_EXPORTER": "none", "OTEL_EXPORTER_OTLP_TIMEOUT": "600000"], gate: gate)
    telemetry.startSpan("old").end()
    async let old = telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { server.requests.count == 1 }
    try await Task.sleep(nanoseconds: 500_000_000)
    telemetry.stopRecording()
    #expect(await old.isComplete)
    gate.open()
    telemetry.startSpan("new").end()
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).isComplete)
    #expect(try received(server) == ["old", "new"])
  }

  /// The report must not say that all is well.
  @Test func reportsWhatTheCollectorTookOnlyInPart() async throws {
    var answer = ProtobufWriter()
    answer.message(1) { $0.varint(1, 2) }
    let reply = TestServer.reply(200, String(decoding: answer.bytes, as: UTF8.self))
    let server = try TestServer { _, _ in [.send(reply)] }
    defer { server.stop() }
    let sink = Sink()
    let telemetry = try make(server, ["OTEL_LOGS_EXPORTER": "none"], sinks: [sink])
    telemetry.startSpan("a").end()
    let report = await telemetry.shutdown(timeout: .seconds(60))
    #expect(report.traces as? [Telemetry.ExportError] == [.partiallyRejected(count: 2, message: "")])
    #expect(sink.dropped.count == 1 && server.requests.count == 1)
  }

  /// A collector or a proxy before it may compress its answer.
  @Test func readsACompressedAnswer() async throws {
    var answer = ProtobufWriter()
    answer.message(1) { $0.varint(1, 2) }
    let body = try #require(Gzip.compress(answer.bytes))
    let head = "HTTP/1.1 200 X\r\nContent-Encoding: gzip\r\nContent-Length: \(body.count)\r\n\r\n"
    let server = try TestServer { _, _ in [.send(Array(head.utf8) + body)] }
    defer { server.stop() }
    let telemetry = try make(server, ["OTEL_LOGS_EXPORTER": "none"])
    telemetry.startSpan("a").end()
    #expect(
      await telemetry.shutdown(timeout: .seconds(60)).traces as? [Telemetry.ExportError] == [
        .partiallyRejected(count: 2, message: "")
      ])
    #expect(server.requests.first?.header("Accept-Encoding")?.contains("gzip") == true)
  }

  @Test func aFlushEndsInTimeAndItsExportGoesOn() async throws {
    let answer = DispatchSemaphore(value: 0)
    let server = try TestServer { _, _ in [.wait(answer), .send(TestServer.reply(200))] }
    defer { server.stop() }
    let telemetry = try make(server, ["OTEL_EXPORTER_OTLP_TIMEOUT": "600000"])
    telemetry.startSpan("a").end()
    async let longer = telemetry.forceFlush(timeout: .seconds(600))
    let report = await telemetry.forceFlush(timeout: .milliseconds(300))
    #expect(report.traces as? [Telemetry.ExportError] == [.timedOut(reason: "")] && report.logs.isEmpty)
    answer.signal()
    #expect(await longer.isComplete, "another caller still waits for the same export")
    #expect(try received(server) == ["a"])
    #expect(await telemetry.forceFlush(timeout: .zero).isComplete, "there is nothing to wait for")
  }

  @Test func eachCallerOfAShutdownWaitsAsLongAsItWants() async throws {
    let answer = DispatchSemaphore(value: 0)
    let server = try TestServer { _, _ in [.wait(answer), .send(TestServer.reply(200))] }
    defer { server.stop() }
    let telemetry = try make(server, ["OTEL_EXPORTER_OTLP_TIMEOUT": "600000"])
    telemetry.startSpan("a").end()
    async let longer = telemetry.shutdown(timeout: .seconds(600))
    try await eventually { server.requests.count == 1 }
    let report = await telemetry.shutdown(timeout: .milliseconds(100))
    #expect(report.traces as? [Telemetry.ExportError] == [.timedOut(reason: "")])
    #expect(report.logs.isEmpty, "there were none")
    answer.signal()
    #expect(await longer.isComplete)
    #expect(await telemetry.shutdown(timeout: .seconds(60)).isComplete, "a later call gets the report of the first")
  }

  @Test func aShutdownEndsInTime() async throws {
    let server = try TestServer { _, _ in [.hang] }
    defer { server.stop() }
    let sink = Sink()
    let telemetry = try make(server, ["OTEL_EXPORTER_OTLP_TIMEOUT": "600000"], sinks: [sink])
    telemetry.startSpan("a").end()
    telemetry.event("e")
    let start = Clock.monotonic()
    let report = await telemetry.shutdown(timeout: .seconds(1))
    #expect(seconds(since: start) >= 0.8)
    for errors in [report.traces, report.logs] {
      guard case .timedOut? = errors.first as? Telemetry.ExportError else {
        Issue.record("\(errors)")
        continue
      }
    }
    // On a slow machine the caller goes on before the sink has both.
    try await eventually { sink.dropped.count == 2 }
    #expect(sink.dropped.map { $0.attributes["o11y.signal"] } == ["traces", "logs"])
    #expect(await telemetry.shutdown(timeout: .seconds(60)).traces.count == 1 && sink.dropped.count == 2)
  }

  @Test func saysWhatWentWrongBeforeTheTimeEnded() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(503, "busy", headers: "Retry-After: 60\r\n"))] }
    defer { server.stop() }
    let telemetry = try make(server, ["OTEL_EXPORTER_OTLP_TIMEOUT": "600000"])
    telemetry.startSpan("a").end()
    let want = Telemetry.ExportError.timedOut(reason: "the collector answered 503: busy")
    // The answer takes a while on a busy machine, and the export waits after it.
    var found: [Telemetry.ExportError]?
    for _ in 0..<400 where found != [want] {
      found = await telemetry.forceFlush(timeout: .milliseconds(300)).traces as? [Telemetry.ExportError]
    }
    #expect(found == [want])
    #expect(await telemetry.shutdown(timeout: .seconds(3)).traces as? [Telemetry.ExportError] == [want])
    #expect(server.requests.count == 1)
  }

  /// There is nothing to wait for, so the report has no fault.
  @Test func aShutdownWithoutTimeFindsNothingToSend() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    for _ in 0..<50 { #expect(try await make(server).shutdown(timeout: .zero).isComplete) }
  }

  /// The export of logs has ended, also for a processor that would still take a record.
  @Test func theDroppedEventIsNotExported() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(400))] }
    defer { server.stop() }
    let (exported, sink) = (MemoryProcessor<Telemetry.LogRecord>(), Sink())
    var options = Libo11y.Options(serviceName: "shop", serviceVersion: "1", deploymentEnvironment: .test)
    options.environment = .values(["OTEL_EXPORTER_OTLP_ENDPOINT": server.url, "OTEL_METRICS_EXPORTER": "none"])
    options.writesLogsToConsole = false
    options.logSinks = [sink]
    options.errorHandler = { _ in }
    options.logProcessors = [exported]
    let telemetry = try Libo11y.make(options)
    telemetry.startSpan("a").end()
    #expect(await telemetry.shutdown(timeout: .seconds(60)).traces.count == 1)
    #expect(sink.dropped.count == 1 && exported.items.isEmpty)
  }

  /// Nothing that an application does in a log sink holds a caller longer than it wants.
  @Test func aBlockedSinkHoldsNoCaller() async throws {
    let server = try TestServer { _, _ in [.pause(0.5), .send(TestServer.reply(400))] }
    defer { server.stop() }
    let (entered, leave) = (DispatchSemaphore(value: 0), DispatchSemaphore(value: 0))
    let sink = Sink { record in
      guard record.eventName == "o11y.telemetry.dropped" else { return }
      entered.signal()
      leave.wait()
    }
    let telemetry = try make(server, sinks: [sink])
    telemetry.startSpan("a").end()
    async let other = telemetry.shutdown(timeout: .seconds(8 * slowness))
    try await eventually { server.requests.count == 1 }
    // Its report is known, so the sink is not its business.
    #expect(await telemetry.shutdown(timeout: .seconds(600)).traces.count == 1)
    let report = await other
    #expect(report.traces as? [Telemetry.ExportError] == [.rejected(status: 400, message: "")])
    #expect(await telemetry.shutdown(timeout: .seconds(60)).traces.count == 1)
    leave.signal()
  }

  /// The report can be ready before the call has set its timer.
  @Test func aBlockedSinkHoldsNoCallerWhenTheReportComesAtOnce() async throws {
    final class Failing: TelemetryProcessor {
      let isQuick = true
      func add(_ item: SpanData, _ token: RecordingToken) {}
      func discard() {}
      func flush(by: DispatchTime, _: FailureWindow, completion: @escaping @Sendable () -> Void) { completion() }
      func shutdown(
        by: DispatchTime, latest: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
      ) {
        window.add(Telemetry.ExportError.unreachable(reason: "x"))
        completion()
      }
    }
    let leave = DispatchSemaphore(value: 0)
    let returned = Lock(0)
    let count = 200
    for _ in 0..<count {
      var parts = Telemetry.Parts(policy: .standard)
      parts.spanProcessors = [Failing()]
      parts.logs.sinks = [Sink { _ in leave.wait() }]
      Telemetry(parts).shutdown(by: .now() + 0.2) { report in
        returned.withLock { $0 += report.traces.count == 1 ? 1 : 0 }
      }
    }
    defer { for _ in 0..<count { leave.signal() } }
    try await eventually { returned.withLock { $0 } == count }
  }

  /// A shutdown without time cannot send anything, and says so every time.
  @Test func aShutdownWithoutTimeSaysWhatIsLost() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    for _ in 0..<100 {
      let telemetry = try make(server, ["OTEL_LOGS_EXPORTER": "none"])
      telemetry.startSpan("a").end()
      #expect(await telemetry.shutdown(timeout: .zero).traces.count == 1)
    }
    #expect(server.connectionCount == 0)
  }

  /// The report is final, also when a processor answers after it.
  @Test func aLateProcessorChangesNoReport() async throws {
    final class Late: TelemetryProcessor {
      let isQuick = true
      let completion = Lock<(@Sendable () -> Void)?>(nil)
      func add(_ item: SpanData, _ token: RecordingToken) {}
      func discard() {}
      func flush(by: DispatchTime, _: FailureWindow, completion: @escaping @Sendable () -> Void) {}
      func shutdown(
        by: DispatchTime, latest: DispatchTime, _: FailureWindow, completion: @escaping @Sendable () -> Void
      ) { self.completion.withLock { $0 = completion } }
    }
    let (late, leave) = (Late(), DispatchSemaphore(value: 0))
    var parts = Telemetry.Parts(policy: .standard)
    parts.spanProcessors = [late]
    parts.logs.sinks = [
      Sink { _ in
        late.completion.withLock { $0.take() }?()
        leave.wait()
      }
    ]
    let telemetry = Telemetry(parts)
    // The sink holds this caller until its timeout, so it gets what the timer finds.
    #expect(await telemetry.shutdown(timeout: .seconds(1)).traces.count == 1)
    leave.signal()
    #expect(await telemetry.shutdown(timeout: .seconds(60)).traces.count == 1)
  }

  /// A window that stays open would stay in the processor for ever.
  @Test func everyWindowCloses() async throws {
    final class Watching: TelemetryProcessor {
      let isQuick = true
      let windows = Lock<[FailureWindow]>([])
      let answers: Bool
      init(answers: Bool) { self.answers = answers }
      func add(_ item: SpanData, _ token: RecordingToken) {}
      func discard() {}
      func flush(by: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void) {
        windows.withLock { $0.append(window) }
        if answers { completion() }
      }
      func shutdown(
        by: DispatchTime, latest: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
      ) { flush(by: by, window, completion: completion) }
    }
    for answers in [true, false] {
      let processor = Watching(answers: answers)
      var parts = Telemetry.Parts(policy: .standard)
      parts.spanProcessors = [processor]
      let telemetry = Telemetry(parts)
      #expect(await telemetry.forceFlush(timeout: .milliseconds(100)).isComplete == answers)
      #expect(await telemetry.shutdown(timeout: .milliseconds(100)).isComplete == answers)
      #expect(processor.windows.withLock { $0.map(\.isClosed) } == [true, true])
    }
  }

  /// The handler cannot wait for itself.
  @Test func anErrorHandlerCanShutDown() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(400))] }
    defer { server.stop() }
    let (handle, report) = (Lock<Telemetry?>(nil), Lock<Telemetry.ExportReport?>(nil))
    let telemetry = try make(server, ["OTEL_LOGS_EXPORTER": "none"]) { _ in
      guard let telemetry = handle.withLock({ $0.take() }) else { return }
      let found = telemetry.shutdownAndWait(timeout: .seconds(600))
      report.withLock { $0 = found }
    }
    handle.withLock { $0 = telemetry }
    telemetry.startSpan("a").end()
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).traces.count == 1)
    try await eventually { report.withLock { $0?.isComplete } == true }
  }

  /// A processor that never answers hides nothing of what another one says.
  @Test(arguments: [false, true]) func aStuckProcessorHoldsNobody(_ isLast: Bool) async throws {
    final class Stuck: TelemetryProcessor {
      func add(_ item: SpanData, _ token: RecordingToken) {}
      func discard() {}
      func flush(by: DispatchTime, _: FailureWindow, completion: @escaping @Sendable () -> Void) {}
      func shutdown(
        by: DispatchTime, latest: DispatchTime, _: FailureWindow, completion: @escaping @Sendable () -> Void
      ) {}
    }
    let server = try TestServer { _, _ in [.send(TestServer.reply(400))] }
    defer { server.stop() }
    var options = Libo11y.Options(serviceName: "shop", serviceVersion: "1", deploymentEnvironment: .test)
    options.environment = .values(["OTEL_EXPORTER_OTLP_ENDPOINT": server.url])
    options.writesLogsToConsole = false
    options.errorHandler = { _ in }
    options.spanProcessors = [Stuck()]
    let telemetry = try Libo11y.make(options)
    telemetry.event("e")
    // The first request of a simulator can take seconds.
    let timeout = Duration.seconds(12 * slowness)
    let report = await isLast ? telemetry.shutdown(timeout: timeout) : telemetry.forceFlush(timeout: timeout)
    #expect(report.traces as? [Telemetry.ExportError] == [.timedOut(reason: "")])
    #expect(report.logs as? [Telemetry.ExportError] == [.rejected(status: 400, message: "")])
  }

  /// The error handler of the application can take as long as it likes, and can wait for a flush itself.
  @Test func anErrorHandlerHoldsNoExport() async throws {
    let server = try TestServer { index, _ in [.send(TestServer.reply(index == 0 ? 400 : 200))] }
    defer { server.stop() }
    let handle = Lock<Telemetry?>(nil)
    let (inner, leave) = (Lock<Telemetry.ExportReport?>(nil), DispatchSemaphore(value: 0))
    let telemetry = try make(server, ["OTEL_LOGS_EXPORTER": "none"]) { _ in
      let report = handle.withLock { $0 }?.forceFlushAndWait(timeout: .seconds(600))
      inner.withLock { $0 = report }
      leave.wait()
    }
    handle.withLock { $0 = telemetry }
    telemetry.startSpan("a").end()
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).traces.count == 1)
    telemetry.startSpan("b").end()
    #expect(await telemetry.forceFlush(timeout: .seconds(600)).isComplete)
    try await eventually { inner.withLock { $0?.isComplete } == true }
    leave.signal()
    handle.withLock { $0 = nil }
    #expect(await telemetry.shutdown(timeout: .seconds(60)).isComplete)
  }

  /// A program that ends after its shutdown still says what went wrong, and a slow handler holds it no longer than
  /// it wants.
  @Test func aShutdownWaitsForTheErrorHandler() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(400))] }
    defer { server.stop() }
    let heard = Lock(false)
    let slow = try make(server, ["OTEL_LOGS_EXPORTER": "none"]) { _ in
      usleep(500_000)
      heard.withLock { $0 = true }
    }
    slow.startSpan("a").end()
    #expect(await slow.shutdown(timeout: .seconds(600)).traces.count == 1)
    #expect(heard.withLock { $0 })

    let leave = DispatchSemaphore(value: 0)
    let stuck = try make(server, ["OTEL_LOGS_EXPORTER": "none"]) { _ in leave.wait() }
    stuck.startSpan("a").end()
    #expect(await stuck.shutdown(timeout: .seconds(1)).traces.count == 1)
    leave.signal()
  }

  /// A handle that is dropped goes at once, however long a call was willing to wait.
  @Test func aLongTimeoutKeepsNothing() async throws {
    final class Mark: Sendable {}
    weak var mark: Mark?
    for (isLast, answer) in [
      (false, 200), (true, 200), (true, 503),
    ] {
      let server = try TestServer { _, _ in
        [.send(TestServer.reply(answer, headers: "Retry-After: 500\r\n"))]
      }
      defer { server.stop() }
      let kept = Mark()
      mark = kept
      let telemetry = try make(server, ["OTEL_EXPORTER_OTLP_TIMEOUT": "600000"]) { [kept] _ in
        withExtendedLifetime(kept) {}
      }
      telemetry.startSpan("a").end()
      telemetry.event("e")
      let timeout = Duration.seconds(answer == 200 ? 600 : 1)
      // This leaves a wait for the next try behind.
      if answer != 200 { await telemetry.forceFlush(timeout: timeout) }
      _ = await isLast ? telemetry.shutdown(timeout: timeout) : telemetry.forceFlush(timeout: timeout)
    }
    try await eventually { mark == nil }
  }

  /// Another processor does not wait for one that blocks its thread, and neither does the caller.
  @Test func aBlockedProcessorHoldsNobody() async throws {
    final class Blocked: TelemetryProcessor {
      let leave = DispatchSemaphore(value: 0)
      let calls = Lock(0)
      func add(_ item: SpanData, _ token: RecordingToken) {}
      func discard() {}
      func flush(by: DispatchTime, _: FailureWindow, completion: @escaping @Sendable () -> Void) {
        calls.withLock { $0 += 1 }
        leave.wait()
      }
      func shutdown(
        by step: DispatchTime, latest: DispatchTime, _ window: FailureWindow,
        completion: @escaping @Sendable () -> Void
      ) {
        flush(by: step, window, completion: completion)
      }
    }
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let blocked = Blocked()
    var options = Libo11y.Options(serviceName: "shop", serviceVersion: "1", deploymentEnvironment: .test)
    options.environment = .values(["OTEL_EXPORTER_OTLP_ENDPOINT": server.url, "OTEL_METRICS_EXPORTER": "none"])
    options.writesLogsToConsole = false
    options.spanProcessors = [blocked]
    let telemetry = try Libo11y.make(options)
    for isLast in [false, true] {
      telemetry.event("e")
      let timeout = Duration.seconds((isLast ? 6 : 12) * slowness)
      let report = await isLast ? telemetry.shutdown(timeout: timeout) : telemetry.forceFlush(timeout: timeout)
      #expect(report.traces as? [Telemetry.ExportError] == [.timedOut(reason: "")] && report.logs.isEmpty)
    }
    #expect(try received(server) == ["e", "e"])
    #expect(blocked.calls.withLock { $0 } == 1, "a second call waits for the first")
    for _ in 0..<2 { blocked.leave.signal() }
  }

  /// Consent for one handle ends while the export of another one hangs.
  @Test func anotherGateFreesAHangingExport() async throws {
    let server = try TestServer { index, _ in index == 0 ? [.hang] : [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let gate = RecordingGate.closed()
    gate.open()
    let app = try make(server, ["OTEL_LOGS_EXPORTER": "none", "OTEL_TRACES_EXPORTER": "none"], gate: gate)
    let service = try make(server, ["OTEL_LOGS_EXPORTER": "none", "OTEL_EXPORTER_OTLP_TIMEOUT": "600000"])
    let parent = try #require(app.startSpan("app").context)
    service.startSpan("child", parent: .context(parent)).end()
    async let flushed = service.forceFlush(timeout: .seconds(600))
    try await eventually { server.requests.count == 1 }
    app.stopRecording()
    #expect(await flushed.isComplete)
    service.startSpan("own").end()
    #expect(await service.shutdown(timeout: .seconds(60)).isComplete)
    #expect(try received(server) == ["child", "own"])
  }

  /// Nobody can shut a handle down that is gone, so its exports end.
  @Test func aDroppedHandleStops() async throws {
    let server = try TestServer { index, _ in index == 0 ? [.hang] : [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let errors = Lock<[Telemetry.ExportError]>([])
    weak var transport: AnyObject?
    do {
      let telemetry = try make(
        server,
        [
          "OTEL_LOGS_EXPORTER": "none", "OTEL_EXPORTER_OTLP_TIMEOUT": "600000", "OTEL_BSP_MAX_EXPORT_BATCH_SIZE": "1",
        ]
      ) { error in if let error = error as? Telemetry.ExportError { errors.withLock { $0.append(error) } } }
      transport = telemetry.transports.first as AnyObject?
      #expect(transport != nil)
      for name in ["a", "b", "c"] { telemetry.startSpan(name).end() }
      try await eventually { server.requests.count == 1 }
    }
    let start = Clock.monotonic()
    try await eventually { transport == nil }
    #expect(seconds(since: start) < 30, "the thread looks for work at least once a minute")
    try await eventually { errors.withLock { $0 } == [.abandoned(count: 3)] }
    #expect(try received(server) == ["a"])
  }

  @Test func cancellingTheTaskEndsNothing() async throws {
    let server = try TestServer { _, _ in [.pause(0.2), .send(TestServer.reply(200))] }
    defer { server.stop() }
    let telemetry = try make(server)
    telemetry.startSpan("a").end()
    let task = Task { await telemetry.shutdown(timeout: .seconds(60)) }
    task.cancel()
    #expect(await task.value.isComplete)
    #expect(try received(server) == ["a"])
  }

  @Test func waitsWithoutATask() async throws {
    let server = try TestServer { index, _ in index < 2 ? [.send(TestServer.reply(200))] : [.hang] }
    defer { server.stop() }
    let telemetry = try make(server, ["OTEL_LOGS_EXPORTER": "none"])
    let isDone = Lock(false)
    Thread {
      telemetry.startSpan("a").end()
      #expect(telemetry.forceFlushAndWait(timeout: .seconds(60)).isComplete)
      telemetry.startSpan("b").end()
      #expect(telemetry.forceFlushAndWait(timeout: .seconds(60)).isComplete)
      telemetry.startSpan("c").end()
      let start = Clock.monotonic()
      #expect(telemetry.shutdownAndWait(timeout: .milliseconds(200)).traces.count == 1)
      #expect(seconds(since: start) < 5)
      isDone.withLock { $0 = true }
    }.start()
    try await eventually { isDone.withLock { $0 } }
  }

  /// Consent ends while a batch is on its way and another one waits.
  @Test func aClosedGateStopsWhatIsOnItsWay() async throws {
    let server = try TestServer { index, _ in index == 0 ? [.hang] : [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let gate = RecordingGate.closed()
    gate.open()
    let telemetry = try make(server, ["OTEL_LOGS_EXPORTER": "none"], gate: gate)
    telemetry.startSpan("old").end()
    async let flushed = telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { server.requests.count == 1 }
    telemetry.startSpan("waiting").end()
    telemetry.stopRecording()
    #expect(await flushed.isComplete, "there is nothing left to wait for")
    gate.open()
    telemetry.startSpan("new").end()
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).isComplete)
    #expect(try received(server) == ["old", "new"])
  }

  @Test(arguments: [
    (Duration.seconds(-1), 0.0), (.zero, 0), (.milliseconds(1500), 1.5), (.seconds(Int64.max), 31_536_000),
  ])
  func boundsEveryTimeout(_ duration: Duration, _ want: Double) {
    let now = DispatchTime.now().uptimeNanoseconds
    let got = Double(DispatchTime(after: duration).uptimeNanoseconds - now) / 1e9
    #expect((want..<want + 1).contains(got))
  }

  // MARK: Metrics

  /// Only metrics go out.
  private static let onlyMetrics = ["OTEL_TRACES_EXPORTER": "none", "OTEL_LOGS_EXPORTER": "none"]

  private func sums(_ server: TestServer, _ name: String) throws -> [Int64] {
    try server.requests.flatMap(metrics).filter { $0.name == name }.map { $0.sum.dataPoints.map(\.asInt).reduce(0, +) }
  }

  @Test func aFlushSendsMetrics() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let variables = ["OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": " Delta "]
    let telemetry = try make(server, variables.merging(Self.onlyMetrics) { $1 })
    let counter = telemetry.counter("c")
    telemetry.observableGauge("g") { $0.observe(1) }
    counter.add(2)
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).isComplete)
    #expect(try received(server).sorted() == ["c", "g"] && server.requests.count == 1, "one request has them all")
    #expect(telemetry.metrics.newsCount(for: 0) == 0)
    counter.add(3)
    #expect(await telemetry.shutdown(timeout: .seconds(60)).isComplete)
    #expect(try sums(server, "c") == [2, 3])
    #expect(server.requests.allSatisfy { $0.head.hasPrefix("POST /v1/metrics ") })
    counter.add(4)
    #expect(telemetry.metrics.newsCount(for: 0) == 0, "nothing is kept that nobody collects")
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).isComplete)
    #expect(server.requests.count == 2)
  }

  @Test func withoutTimeAMeasurementIsLost() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    for isObserved in [true, false] {
      let telemetry = try make(server, Self.onlyMetrics)
      if isObserved { telemetry.observableGauge("g") { $0.observe(1) } } else { telemetry.gauge("g").record(1) }
      #expect(await telemetry.shutdown(timeout: .zero).metrics.count == 1)
    }
    #expect(server.connectionCount == 0)
  }

  @Test func metricsGoOutAtTheInterval() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let telemetry = try make(server, ["OTEL_METRIC_EXPORT_INTERVAL": "50"].merging(Self.onlyMetrics) { $1 })
    telemetry.counter("c").add(1)
    try await eventually { server.requests.count >= 3 }
    #expect(try sums(server, "c").allSatisfy { $0 == 1 })
    _ = await telemetry.shutdown(timeout: .seconds(60))
  }

  /// While a collector does not answer, the changes go on adding up and none is lost.
  @Test func nothingPilesUpBehindASlowCollector() async throws {
    let answer = DispatchSemaphore(value: 0)
    let server = try TestServer { index, _ in (index == 0 ? [.wait(answer)] : []) + [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let variables = [
      "OTEL_METRIC_EXPORT_INTERVAL": "20", "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
      "OTEL_EXPORTER_OTLP_TIMEOUT": "600000",
    ]
    let telemetry = try make(server, variables.merging(Self.onlyMetrics) { $1 })
    let counter = telemetry.counter("c")
    counter.add(1)
    try await eventually { server.requests.count == 1 }
    for _ in 0..<10 {
      counter.add(1)
      try await Task.sleep(nanoseconds: 30_000_000)
    }
    answer.signal()
    try await eventually { server.requests.count >= 2 }
    #expect(await telemetry.shutdown(timeout: .seconds(60)).isComplete)
    #expect(try sums(server, "c") == [1, 10])
  }

  @Test func reportsWhatHappensToMetrics() async throws {
    var rejected = ProtobufWriter()
    rejected.message(1) {
      $0.varint(1, 7)
      $0.string(2, "too old")
    }
    let body = rejected.bytes
    let server = try TestServer { index, _ in
      index > 0
        ? [.send(TestServer.reply(400, "no"))]
        : [.send(Array("HTTP/1.1 200 X\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body)]
    }
    defer { server.stop() }
    let sink = Sink()
    let telemetry = try make(server, Self.onlyMetrics, sinks: [sink])
    telemetry.counter("c").add(1)
    let first = await telemetry.forceFlush(timeout: .seconds(60))
    #expect(first.metrics as? [Telemetry.ExportError] == [.partiallyRejected(count: 7, message: "too old")])
    let last = await telemetry.shutdown(timeout: .seconds(60))
    #expect(last.metrics as? [Telemetry.ExportError] == [.rejected(status: 400, message: "no")])
    #expect(last.traces.isEmpty && last.logs.isEmpty)
    #expect(sink.dropped.map { $0.attributes["o11y.signal"] } == ["metrics"])
  }

  /// The others still go out, and the caller waits no longer than it said.
  @Test func aStuckCallbackIsReported() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let telemetry = try make(server, Self.onlyMetrics)
    let release = DispatchSemaphore(value: 0)
    defer { release.signal() }
    telemetry.observableGauge("stuck") { _ in
      release.wait()
      release.signal()
    }
    telemetry.counter("c").add(1)
    let want = Telemetry.ExportError.timedOut(reason: "the callback of the instrument stuck has not returned")
    for _ in 0..<2 {
      let report = await telemetry.forceFlush(timeout: .seconds(30))
      #expect(report.metrics as? [Telemetry.ExportError] == [want])
    }
    #expect(await telemetry.shutdown(timeout: .seconds(30)).metrics as? [Telemetry.ExportError] == [want])
    #expect(try received(server) == ["c", "c", "c"])
  }

  /// A blocked collection queue cannot hold up shutdown.
  @Test func aShutdownDoesNotWaitForACollection() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    // The error handler runs on its own queue and can finish after the shutdown deadline.
    let expected = Telemetry.ExportError.timedOut(reason: "the metrics were not collected in time")
    let (allowDelivery, delivered) = (DispatchSemaphore(value: 0), Lock(false))
    defer { allowDelivery.signal() }
    let telemetry = try make(server, Self.onlyMetrics) { error in
      guard error as? Telemetry.ExportError == expected else { return }
      _ = allowDelivery.wait(timeout: .now() + 30)
      delivered.withLock { $0 = true }
    }
    let release = DispatchSemaphore(value: 0)
    defer { release.signal() }
    // The timeout keeps a regression from hanging the suite. Only the caller should release this queue.
    let expired = Lock(false)
    telemetry.metrics.queue.async {
      if release.wait(timeout: .now() + .seconds(5 * slowness)) == .timedOut { expired.withLock { $0 = true } }
    }
    telemetry.counter("c").add(1)
    // Check the completion itself. On a busy cooperative pool the test task can resume much later.
    let report: Telemetry.ExportReport = await withCheckedContinuation { continuation in
      telemetry.shutdown(by: .now() + .milliseconds(300)) { report in
        release.signal()
        continuation.resume(returning: report)
      }
    }
    #expect(report.metrics as? [Telemetry.ExportError] == [expected])
    allowDelivery.signal()
    try await eventually { delivered.withLock { $0 } }
    telemetry.metrics.queue.sync {}
    #expect(!expired.withLock { $0 }, "shutdown returned before the collection queue was released")
    #expect(server.connectionCount == 0, "what was collected late does not go out")
  }

  @Test func aReleasedHandleSaysWhichMetricsAreLost() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let (errors, calls) = (Lock<[String]>([]), Lock(0))
    let (isHeld, release) = (Lock(false), DispatchSemaphore(value: 0))
    defer { release.signal() }
    do {
      let telemetry = try make(
        server, ["OTEL_METRIC_EXPORT_INTERVAL": "50"].merging(Self.onlyMetrics) { $1 }
      ) { error in errors.withLock { $0.append("\(error)") } }
      telemetry.counter("a").add(1)
      try await eventually { server.requests.count > 0 }
      // No collection comes between what follows and the end of the handle.
      telemetry.metrics.queue.async {
        isHeld.withLock { $0 = true }
        release.wait()
      }
      try await eventually { isHeld.withLock { $0 } }
      telemetry.counter("a").add(1)
      telemetry.gauge("b").record(1)
      telemetry.observableGauge("g") { _ in calls.withLock { $0 += 1 } }
    }
    let want = "the handle was released without a shutdown, and 2 items are lost"
    try await eventually { errors.withLock { $0.contains(want) } }
    release.signal()
    try await Task.sleep(nanoseconds: 300_000_000)
    #expect(calls.withLock { $0 } == 0, "nothing is collected any more")
  }

  @Test func theEndOfAGrantTakesItsMetrics() async throws {
    let server = try TestServer { index, _ in
      index == 0 ? [.send(TestServer.reply(503, headers: "Retry-After: 500\r\n"))] : [.send(TestServer.reply(200))]
    }
    defer { server.stop() }
    let gate = RecordingGate.closed()
    gate.open()
    let telemetry = try make(
      server, ["OTEL_EXPORTER_OTLP_TIMEOUT": "600000"].merging(Self.onlyMetrics) { $1 }, gate: gate)
    let counter = telemetry.counter("c")
    counter.add(1)
    async let old = telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { server.requests.count == 1 }
    telemetry.stopRecording()
    #expect(await old.isComplete)
    gate.open()
    counter.add(10)
    #expect(await telemetry.forceFlush(timeout: .seconds(60)).isComplete)
    #expect(try sums(server, "c") == [1, 10])
  }
}

#if os(macOS) || os(Linux)
  /// Thread Sanitizer keeps a signal back until its thread makes a call that it watches. On macOS the signal goes to
  /// the main thread, which waits in its run loop and makes none.
  private let signalsArrive: Bool = {
    #if os(macOS)
      return dlsym(UnsafeMutableRawPointer(bitPattern: -2), "__tsan_init") == nil
    #else
      return true
    #endif
  }()

  /// Only one test changes it, before the signal that reads it.
  nonisolated(unsafe) private var previousHandler: (@convention(c) (Int32) -> Void)?

  @Suite(.serialized, .enabled(if: canExport)) struct SignalTests {
    /// The address of the handler, which is 0 for what the system does.
    private func handler(_ signal: Int32) -> Int {
      var action = sigaction()
      sigaction(signal, nil, &action)
      #if canImport(Darwin)
        return unsafeBitCast(action.__sigaction_u.__sa_handler, to: Int.self)
      #else
        return unsafeBitCast(action.__sigaction_handler.sa_handler, to: Int.self)
      #endif
    }

    private func action(_ signal: Int32) -> Bool { handler(signal) == 0 }

    @Test(.enabled(if: signalsArrive)) func shutsDownOnASignal() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
      defer { server.stop() }
      let handles = try [make(server), make(server)]
      #expect(action(SIGUSR2), "the signal would end the tests")
      let tasks = handles.map { telemetry in Task { await telemetry.shutdownOnSignals([SIGUSR2, SIGUSR1]) } }
      for telemetry in handles { telemetry.startSpan("a").end() }
      try await eventually { !action(SIGUSR2) }
      // The second handle waits on its own.
      try await Task.sleep(nanoseconds: 200_000_000)
      kill(getpid(), SIGUSR2)
      for task in tasks { #expect(await task.value.isComplete) }
      #expect(try received(server) == ["a", "a"])
      #expect(action(SIGUSR2) && action(SIGUSR1), "both do what they did before")
    }

    /// The host can take a signal over while somebody waits for it.
    @Test func leavesAHandlerOfTheHostAlone() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
      defer { server.stop() }
      let telemetry = try make(server)
      let task = Task { await telemetry.shutdownOnSignals([SIGUSR2]) }
      try await eventually { !action(SIGUSR2) }
      signal(SIGUSR2, SIG_IGN)
      task.cancel()
      #expect(await task.value.isComplete && !action(SIGUSR2))
      signal(SIGUSR2, SIG_DFL)
    }

    /// A host can set a handler later that also calls the one from before.
    @Test(.enabled(if: signalsArrive)) func aHandlerThatCallsOursStays() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
      defer { server.stop() }
      let telemetry = try make(server)
      let task = Task { await telemetry.shutdownOnSignals([SIGUSR2]) }
      try await eventually { !action(SIGUSR2) }
      defer { signal(SIGUSR2, SIG_DFL) }
      var ours = sigaction()
      #if canImport(Darwin)
        sigaction(SIGUSR2, nil, &ours)
        previousHandler = ours.__sigaction_u.__sa_handler
      #else
        sigaction(SIGUSR2, nil, &ours)
        previousHandler = ours.__sigaction_handler.sa_handler
      #endif
      signal(SIGUSR2) { previousHandler?($0) }
      let theirs = handler(SIGUSR2)
      kill(getpid(), SIGUSR2)
      #expect(await task.value.isComplete)
      #expect(handler(SIGUSR2) == theirs)
    }

    /// Whoever sends a signal twice means it, however busy the process is.
    @Test(.enabled(if: signalsArrive)) func onlyTheFirstSignalIsCaught() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
      defer { server.stop() }
      signal(SIGUSR2, SIG_IGN)
      defer { signal(SIGUSR2, SIG_DFL) }
      let telemetry = try make(server)
      let task = Task { await telemetry.shutdownOnSignals([SIGUSR2]) }
      try await eventually { handler(SIGUSR2) != unsafeBitCast(SIG_IGN, to: Int.self) }
      let isIgnoredAtOnce = Lock(false)
      Thread {
        // It reaches the thread that raises it before this returns.
        var set = sigset_t()
        sigemptyset(&set)
        sigaddset(&set, SIGUSR2)
        pthread_sigmask(SIG_UNBLOCK, &set, nil)
        raise(SIGUSR2)
        let isIgnored = handler(SIGUSR2) == unsafeBitCast(SIG_IGN, to: Int.self)
        isIgnoredAtOnce.withLock { $0 = isIgnored }
      }.start()
      #expect(await task.value.isComplete)
      try await eventually { isIgnoredAtOnce.withLock { $0 } }
    }

    /// The signal ends the process if it does what it did before too early, which happens only now and then.
    @Test(.enabled(if: signalsArrive)) func aSignalIsTakenBeforeItIsGivenBack() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
      defer { server.stop() }
      for _ in 0..<200 {
        let telemetry = try make(server)
        let task = Task { await telemetry.shutdownOnSignals([SIGUSR2]) }
        try await eventually { !action(SIGUSR2) }
        kill(getpid(), SIGUSR2)
        #expect(await task.value.isComplete)
      }
    }

    @Test func shutsDownWhenItsTaskEnds() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
      defer { server.stop() }
      for pause in [0, 100_000_000] as [UInt64] {
        let telemetry = try make(server)
        telemetry.startSpan("a").end()
        let task = Task { await telemetry.shutdownOnSignals([SIGUSR2]) }
        try await Task.sleep(nanoseconds: pause)
        task.cancel()
        #expect(await task.value.isComplete && action(SIGUSR2))
      }
      #expect(try received(server) == ["a", "a"])
    }
  }
#endif
