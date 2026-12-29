import Dispatch
import Foundation
import Testing

@testable import Libo11y

/// Answers requests when the test says so.
final class ManualTransport: HTTPTransport {
  struct Sent: Sendable {
    let request: HTTPRequest
    let time: UInt64
  }
  private struct State {
    var sent: [Sent] = []
    /// What hears of the last request. The exporter is in it, so it goes once it is called.
    var completion: (@Sendable (HTTPOutcome) -> Void)?
    var cancelled = 0
    var answers: [HTTPOutcome] = []
  }
  private let state = Lock(State())

  var sent: [Sent] { state.withLock { $0.sent } }
  var cancelled: Int { state.withLock { $0.cancelled } }

  private let onSend: @Sendable () -> Void

  /// Answers the next requests at once, and leaves later ones waiting.
  init(_ answers: HTTPOutcome..., onSend: @escaping @Sendable () -> Void = {}) {
    self.onSend = onSend
    state.withLock { $0.answers = answers }
  }

  func send(_ request: HTTPRequest, completion: @escaping @Sendable (HTTPOutcome) -> Void) -> @Sendable () -> Void {
    let answer: HTTPOutcome? = state.withLock { state in
      state.sent.append(Sent(request: request, time: Clock.monotonic()))
      state.completion = completion
      return state.answers.isEmpty ? nil : state.answers.removeFirst()
    }
    onSend()
    if let answer { self.answer(answer) }
    return { [self] in
      state.withLock { $0.cancelled += 1 }
      self.answer(.cancelled)
    }
  }

  /// Answers the last request, unless it has an answer.
  func answer(_ outcome: HTTPOutcome) { state.withLock { $0.completion.take() }?(outcome) }

  func stop(by deadline: DispatchTime, completion: @escaping @Sendable (Bool) -> Void) { completion(true) }
}

extension OTLPExporter {
  fileprivate func end(by deadline: DispatchTime) { stop(by: deadline, latest: deadline + 60) }
}

private let ok = HTTPOutcome.reply(.init(status: 200))

private func reply(_ status: Int, _ body: String = "", retryAfter: String? = nil) -> HTTPOutcome {
  .reply(.init(status: status, retryAfter: retryAfter, body: Array(body.utf8)))
}

/// An exporter of numbers whose waits are a hundredth of the real ones, and what it says.
private final class Subject: Sendable {
  let exporter: OTLPExporter<UInt8>
  let transport: ManualTransport
  private let results = Lock<[Telemetry.ExportError?]>([])
  private let reports = Lock<[Telemetry.ExportError]>([])

  /// `encodingTime` is in microseconds.
  init(
    _ transport: ManualTransport, first: Double = 0.05, encodingTime: UInt32 = 0,
    _ change: (inout ExporterConfiguration) -> Void = { _ in }
  ) {
    var configuration = ExporterConfiguration(url: "http://c/v1/traces")
    configuration.compresses = false
    // Longer than a test takes on a very busy machine.
    configuration.timeout = 10_000_000_000_000
    change(&configuration)
    var retry = OTLPExporter<UInt8>.Retry()
    (retry.first, retry.longest, retry.random) = (first, 0.3, { 0.5 })
    self.transport = transport
    exporter = OTLPExporter(configuration, transport, retry: retry) { [reports] error in
      if let error = error as? Telemetry.ExportError { reports.withLock { $0.append(error) } }
    } encode: { items in
      usleep(encodingTime)
      return items
    }
  }

  func export(_ items: [UInt8], _ token: RecordingToken) {
    export(items.map { Recorded(item: $0, token: token) })
  }

  func export(_ batch: [Recorded<UInt8>]) {
    exporter.export(batch) { [results] result in
      results.withLock {
        switch result {
        case .success: $0.append(nil)
        case .failure(let error): $0.append(error as? Telemetry.ExportError)
        }
      }
    }
  }

  func result() async throws -> Telemetry.ExportError? {
    try await eventually { !self.results.withLock { $0.isEmpty } }
    return results.withLock { $0.removeFirst() }
  }

  var hasResult: Bool { exporter.queue.sync { results.withLock { !$0.isEmpty } } }
  var reported: [Telemetry.ExportError] { reports.withLock { $0 } }
  var bodies: [[UInt8]] { transport.sent.map(\.request.body) }
}

private func openGate() throws -> (RecordingGate, RecordingToken) {
  let gate = RecordingGate.closed()
  gate.open()
  return (gate, try #require(gate.token))
}

@Suite struct OTLPExporterTests {
  private let token: RecordingToken

  init() throws { token = try #require(RecordingGate.alwaysOpen().token) }

  @Test func sendsABatchOnce() async throws {
    let subject = Subject(ManualTransport(ok)) {
      $0.headers = [.init(name: "k", value: "v")]
      ($0.certificateAuthority, $0.proxy, $0.timeout) = ("ca", "p", 10_000_000_000)
    }
    let before = DispatchTime.now()
    subject.export([1, 2], token)
    #expect(try await subject.result() == nil)
    let request = try #require(subject.transport.sent.first?.request)
    #expect(subject.bodies == [[1, 2]] && request.url == "http://c/v1/traces" && request.mayGoOn())
    #expect(request.certificateAuthority == "ca" && request.proxy == "p")
    #expect(
      request.headers == [
        .init(name: "k", value: "v"), .init(name: "Content-Type", value: "application/x-protobuf"),
        .init(name: "User-Agent", value: "libo11y-swift/\(libo11yVersion)"),
      ])
    #expect(request.deadline >= before + 10 && request.deadline <= .now() + 10)
  }

  @Test func compresses() async throws {
    let subject = Subject(ManualTransport(ok)) { $0.compresses = true }
    subject.export([UInt8](repeating: 7, count: 1000), token)
    #expect(try await subject.result() == nil)
    let request = try #require(subject.transport.sent.first?.request)
    #expect(request.body.count < 100 && request.body.first == 0x1F)
    #expect(request.headers.contains(.init(name: "Content-Encoding", value: "gzip")))
  }

  @Test(arguments: [reply(408), reply(429), reply(502), reply(503), reply(504), .failed("no route")])
  func triesAgain(_ outcome: HTTPOutcome) async throws {
    let subject = Subject(ManualTransport(outcome, outcome, ok))
    subject.export([1], token)
    #expect(try await subject.result() == nil)
    let times = subject.transport.sent.map(\.time)
    try #require(times.count == 3)
    #expect(subject.bodies == [[1], [1], [1]] && subject.reported.isEmpty)
    #expect(times[1] - times[0] >= 50_000_000 && times[2] - times[1] >= 75_000_000)
  }

  @Test(arguments: [100, 204 + 100, 302, 400, 401, 404, 413, 500, 501, 505]) func givesUp(_ status: Int) async throws {
    let subject = Subject(ManualTransport(reply(status, "no")))
    subject.export([1], token)
    #expect(try await subject.result() == .rejected(status: status, message: "no"))
    #expect(subject.bodies.count == 1)
  }

  @Test func givesUpBeforeAWaitThatIsTooLong() async throws {
    let subject = Subject(ManualTransport(reply(503, "busy")), first: 100_000)
    subject.export([1], token)
    #expect(try await subject.result() == .rejected(status: 503, message: "busy"))
    let throttled = Subject(ManualTransport(reply(429, retryAfter: "99999999999999999999999")))
    throttled.export([1], token)
    #expect(try await throttled.result() == .rejected(status: 429, message: ""))
  }

  @Test func noWaitGrowsPastTheLongest() async throws {
    let failed = HTTPOutcome.failed("x")
    let transport = ManualTransport(failed, failed, failed, failed, failed, failed, failed, failed, failed, failed, ok)
    let subject = Subject(transport)
    subject.export([1], token)
    #expect(try await subject.result() == nil)
    let times = subject.transport.sent.map(\.time)
    // The last one would take 1.9 seconds, and takes 0.3.
    try #require(times.count == 11)
    #expect(zip(times.dropFirst(), times).contains { $0 - $1 >= 290_000_000 })
    #expect(times[10] - times[9] < 1_500_000_000)
    #expect(subject.exporter.problem.isEmpty, "a later export has not run into it")
  }

  @Test func waitsAsLongAsTheCollectorAsks() async throws {
    let subject = Subject(ManualTransport(reply(503, retryAfter: "1"), ok))
    subject.export([1], token)
    #expect(try await subject.result() == nil)
    let times = subject.transport.sent.map(\.time)
    #expect(times.count == 2 && times[1] - times[0] >= 1_000_000_000)
  }

  @Test func saysWhatRanOutOfTime() async throws {
    let subject = Subject(ManualTransport(.failed("refused"), .timedOut("no answer")))
    subject.export([1], token)
    #expect(try await subject.result() == .timedOut(reason: "cannot reach the collector: refused"))
    let silent = Subject(ManualTransport(.timedOut("no answer")))
    silent.export([1], token)
    #expect(try await silent.result() == .timedOut(reason: "no answer"))
  }

  @Test func reportsWhatTheCollectorRejected() async throws {
    var writer = ProtobufWriter()
    writer.message(1) {
      $0.varint(1, 3)
      $0.string(2, "too old\nor so")
    }
    var cut = HTTPReply(status: 200, body: writer.bytes)
    let subject = Subject(ManualTransport(.reply(cut)))
    subject.export([1], token)
    #expect(try await subject.result() == .partiallyRejected(count: 3, message: "too old or so"))
    #expect(subject.bodies.count == 1 && subject.reported.isEmpty)
    var warning = ProtobufWriter()
    warning.message(1) { $0.string(2, "slow down") }
    let warned = Subject(ManualTransport(.reply(.init(status: 200, body: warning.bytes))))
    warned.export([1], token)
    #expect(try await warned.result() == nil)
    #expect(warned.reported == [.partiallyRejected(count: 0, message: "slow down")])
    cut.isCut = true
    let other = Subject(ManualTransport(.reply(cut)))
    other.export([1], token)
    #expect(try await other.result() == nil && other.reported.isEmpty)
  }

  @Test func readsTheMessageOfARefusal() async throws {
    var status = ProtobufWriter()
    status.varint(1, 3)
    status.string(2, "bad span " + String(repeating: "é", count: 500))
    let subject = Subject(
      ManualTransport(.reply(.init(status: 400, body: status.bytes)), reply(400, "<h1>\u{1B}[2J</h1>")))
    subject.export([1], token)
    let want = "bad span " + String(repeating: "é", count: 247)
    #expect(try await subject.result() == .rejected(status: 400, message: want))
    subject.export([1], token)
    #expect(try await subject.result() == .rejected(status: 400, message: "<h1> [2J</h1>"))
    // Each of these has the form of a message with fields that a status does not have.
    for text in ["error", "Error", "503", "quota hit"] {
      let subject = Subject(ManualTransport(reply(400, text)))
      subject.export([1], token)
      #expect(try await subject.result() == .rejected(status: 400, message: text))
    }
    let detailed = Subject(ManualTransport(.reply(.init(status: 400, body: status.bytes + [0x1A, 1, 65]))))
    detailed.export([1], token)
    #expect(try await detailed.result() == .rejected(status: 400, message: want))
    let cut = Subject(ManualTransport(.reply(.init(status: 400, body: status.bytes + [0x1A, 9, 65], isCut: true))))
    cut.export([1], token)
    #expect(try await cut.result() == .rejected(status: 400, message: want))
  }

  // MARK: The recording gate

  @Test func sendsNothingWithARetiredToken() async throws {
    let (gate, retired) = try openGate()
    gate.close()
    let subject = Subject(ManualTransport(ok))
    subject.export([1], retired)
    #expect(try await subject.result() == nil)
    #expect(subject.bodies.isEmpty)
    subject.export([.init(item: 1, token: retired), .init(item: 2, token: token)])
    #expect(try await subject.result() == nil)
    #expect(subject.bodies == [[2]])
  }

  @Test func theTransportSeesAClosedGate() async throws {
    let (gate, mine) = try openGate()
    let subject = Subject(ManualTransport())
    subject.export([.init(item: 1, token: mine), .init(item: 2, token: token)])
    try await eventually { subject.bodies.count == 1 }
    let sent = try #require(subject.transport.sent.first)
    #expect(sent.request.mayGoOn())
    gate.close()
    #expect(!sent.request.mayGoOn())
    // The gate tells the exporter, which cancels the request.
    try await eventually { subject.bodies == [[1, 2], [2]] }
    subject.transport.answer(ok)
    #expect(try await subject.result() == nil)
  }

  /// The transport can see the end of a grant before anybody has told the exporter.
  @Test func aRequestThatTheTransportRefusesGoesOutWithoutTheRest() async throws {
    let (gate, mine) = try openGate()
    let subject = Subject(ManualTransport(.cancelled, ok) { gate.close() })
    subject.export([.init(item: 1, token: mine), .init(item: 2, token: token)])
    #expect(try await subject.result() == nil)
    #expect(subject.bodies == [[1, 2], [2]])
  }

  @Test func discardingCancelsARequestAndSendsTheRest() async throws {
    let (gate, mine) = try openGate()
    let subject = Subject(ManualTransport())
    subject.export([.init(item: 1, token: mine), .init(item: 2, token: token)])
    try await eventually { subject.bodies.count == 1 }
    subject.exporter.discard()
    subject.exporter.queue.sync {}
    #expect(subject.transport.cancelled == 0, "nothing in it is retired")
    gate.close()
    subject.exporter.discard()
    try await eventually { subject.bodies == [[1, 2], [2]] }
    #expect(subject.transport.cancelled == 1)
    subject.transport.answer(ok)
    #expect(try await subject.result() == nil)
  }

  @Test func discardingEndsAWait() async throws {
    let (gate, mine) = try openGate()
    let subject = Subject(ManualTransport(.failed("x")), first: 600)
    subject.export([1], mine)
    try await eventually { subject.bodies.count == 1 }
    #expect(!subject.hasResult)
    gate.close()
    subject.exporter.discard()
    #expect(try await subject.result() == nil)
    #expect(subject.bodies.count == 1)
  }

  @Test func aWaitLeavesOutWhatWasRetiredInIt() async throws {
    let (gate, mine) = try openGate()
    let subject = Subject(ManualTransport(.failed("x"), ok) { gate.close() })
    subject.export([.init(item: 1, token: mine), .init(item: 2, token: token)])
    #expect(try await subject.result() == nil)
    #expect(subject.bodies == [[1, 2], [2]])
  }

  /// Nobody tells this exporter that the gate of another handle has closed.
  @Test func hearsOfEveryGate() async throws {
    let (gate, other) = try openGate()
    var provenance = Provenance()
    provenance.add(other)
    let joined = provenance.joined(to: token)
    let subject = Subject(ManualTransport())
    subject.export([.init(item: 1, token: joined), .init(item: 2, token: token)])
    try await eventually { subject.bodies.count == 1 }
    gate.close()
    try await eventually { subject.bodies == [[1, 2], [2]] }
    subject.transport.answer(ok)
    #expect(try await subject.result() == nil)

    let (second, mine) = try openGate()
    // A grant can last for the whole life of an app, so nothing stays behind.
    let done = Subject(ManualTransport(ok, ok))
    for _ in 0..<2 {
      done.export([1, 2], mine)
      #expect(try await done.result() == nil)
    }
    #expect(mine.observerCount == 0)
    let waiting = Subject(ManualTransport(.failed("x")), first: 600)
    waiting.export([1], mine)
    try await eventually { waiting.bodies.count == 1 }
    second.close()
    #expect(try await waiting.result() == nil)
  }

  /// A shutdown or the end of the handle does not wait until the exporter has time to listen.
  @Test(arguments: [false, true]) func endsWhileItEncodes(_ isAbandoned: Bool) async throws {
    let subject = Subject(ManualTransport(ok), encodingTime: 500_000)
    subject.export([1], token)
    usleep(100_000)
    if isAbandoned { subject.exporter.abandon() } else { subject.exporter.end(by: .now() + 0.05) }
    #expect(try await subject.result() == .timedOut(reason: ""))
    #expect(subject.bodies.isEmpty)
  }

  /// A transport that was busy can come to a request only after the shutdown.
  @Test(arguments: [false, true]) func theTransportSeesTheEndOfAShutdown(_ isAbandoned: Bool) async throws {
    let subject = Subject(ManualTransport())
    subject.export([1], token)
    try await eventually { subject.bodies.count == 1 }
    let request = try #require(subject.transport.sent.first?.request)
    subject.exporter.queue.sync {
      if isAbandoned { subject.exporter.abandon() } else { subject.exporter.end(by: .now() + 0.2) }
      #expect(isAbandoned || request.mayGoOn())
      usleep(300_000)
      #expect(!request.mayGoOn())
    }
    #expect(try await subject.result() == .timedOut(reason: ""))
  }

  /// Nothing is left to be sent again.
  @Test func aBusyCollectorDoesNotKeepAnEmptyBatch() async throws {
    let (gate, mine) = try openGate()
    let subject = Subject(ManualTransport())
    subject.export([1], mine)
    try await eventually { subject.bodies.count == 1 }
    gate.close()
    subject.transport.answer(reply(503, retryAfter: "500"))
    #expect(try await subject.result() == nil)
  }

  /// A collector can repeat the request in its answer.
  @Test(arguments: [
    "POST /v1/traces?key=exampleVALUE HTTP/1.1", "bad token abcd1234", "the key was exampl",
    "caf\u{e9} \u{e9}t\u{e9} secret",
  ])
  func showsNoSecretOfTheRequest(_ text: String) async throws {
    var partial = ProtobufWriter()
    partial.message(1) {
      $0.varint(1, 1)
      $0.string(2, text)
    }
    let answers = [reply(400, text), reply(503, text), .reply(.init(status: 200, body: partial.bytes))]
    for answer in answers {
      let subject = Subject(ManualTransport(answer), first: 1_000_000) {
        $0.url = "http://c/v1/traces?key=exampleVALUE&n=1&k=caf%C3%A9%20%C3%A9t%C3%A9%20secret"
        $0.headers = [.init(name: "Authorization", value: "Bearer abcd1234efgh"), .init(name: "x", value: "bad")]
      }
      subject.export([1], token)
      let error = try #require(try await subject.result())
      #expect("\(error)".contains("is not shown") == (text != "the key was exampl"), "\(error)")
    }
  }

  @Test func aShortSecretIsOneToo() {
    var configuration = ExporterConfiguration(url: "http://c/?pin=987&n=1&k=Bearer+plusvalue")
    configuration.headers = [
      .init(name: "k", value: "abc xyz def"), .init(name: "empty", value: ""),
      .init(name: "authorization", value: "Bearer\tsupersecret99"), .init(name: "id", value: "me:SECRETVALUE"),
      .init(name: "quoted", value: "ApiKey key=\"QUOTEDVALUE\""), .init(name: "path", value: "me/PATHVALUE"),
      .init(name: "base64", value: "ab/c+efghijk"),
    ]
    for text in [
      "unknown key SECRETVALUE", "invalid token supersecret99", "/v1?pin=987 ", "987", "key: abc xyz def.", "n=1",
      "at 1", "bad QUOTEDVALUE", "bad PATHVALUE", "bad plusvalue", "key ab/c+efg...",
    ] {
      #expect(configuration.repeatsSecret(text), "\(text)")
    }
    for text in ["", "code 19870", "abc xyz", "2 of 10 spans", "bad 1st span"] {
      #expect(!configuration.repeatsSecret(text), "\(text)")
    }
  }

  /// Encoding takes time too.
  @Test func sendsNothingAfterItsDeadline() async throws {
    let subject = Subject(ManualTransport(ok), encodingTime: 100_000) { $0.timeout = 50_000_000 }
    subject.export([1], token)
    #expect(try await subject.result() == .timedOut(reason: ""))
    #expect(subject.bodies.isEmpty)
  }

  // MARK: Shutdown

  /// The collector can have decided although its answer has no end.
  @Test func theStatusDecidesAlsoAtTheEnd() async throws {
    final class Deciding: HTTPTransport {
      let isSent = Lock(false)
      func send(_: HTTPRequest, completion: @escaping @Sendable (HTTPOutcome) -> Void) -> @Sendable () -> Void {
        isSent.withLock { $0 = true }
        return { completion(.reply(.init(status: 200, isCut: true))) }
      }
      func stop(by deadline: DispatchTime, completion: @escaping @Sendable (Bool) -> Void) { completion(true) }
    }
    let (transport, result) = (Deciding(), Lock<Bool?>(nil))
    let exporter = OTLPExporter<UInt8>(ExporterConfiguration(url: "http://c"), transport) { _ in
    } encode: {
      $0
    }
    exporter.export([.init(item: 1, token: token)]) { found in
      result.withLock { if case .success = found { $0 = true } else { $0 = false } }
    }
    try await eventually { transport.isSent.withLock { $0 } }
    exporter.end(by: .now() + 0.05)
    try await eventually { result.withLock { $0 != nil } }
    #expect(result.withLock { $0 } == true)
  }

  /// A transport that cannot end a request, such as one that waits for a name server, hides no reason.
  @Test func aTransportThatDoesNotAnswerHidesNothing() async throws {
    final class Deaf: HTTPTransport {
      let sent = Lock(0)
      func send(_: HTTPRequest, completion: @escaping @Sendable (HTTPOutcome) -> Void) -> @Sendable () -> Void {
        let isFirst = sent.withLock { count in
          count += 1
          return count == 1
        }
        if isFirst { completion(reply(503, "busy", retryAfter: "0")) }
        return {}
      }
      func stop(by deadline: DispatchTime, completion: @escaping @Sendable (Bool) -> Void) { completion(false) }
    }
    let (transport, result) = (Deaf(), Lock<(any Error)?>(nil))
    var retry = OTLPExporter<UInt8>.Retry()
    retry.first = 0.01
    let exporter = OTLPExporter<UInt8>(ExporterConfiguration(url: "http://c"), transport, retry: retry) { _ in
    } encode: {
      $0
    }
    exporter.export([.init(item: 1, token: token)]) { found in
      if case .failure(let error) = found { result.withLock { $0 = error } }
    }
    try await eventually { transport.sent.withLock { $0 } == 2 }
    let latest = DispatchTime.now() + 0.2
    exporter.stop(by: .now(), latest: latest)
    try await eventually { result.withLock { $0 != nil } }
    #expect(DispatchTime.now() >= latest)
    let want = Telemetry.ExportError.timedOut(reason: "the collector answered 503: busy")
    #expect(result.withLock { $0 } as? Telemetry.ExportError == want)
  }

  /// `Retry-After` is the least that the collector wants, and libo11y's own wait has no point any more.
  @Test func aShutdownWaitsOnlyForTheCollector() async throws {
    let subject = Subject(ManualTransport(reply(503, retryAfter: "0"), ok), first: 600)
    subject.export([1], token)
    try await eventually { !subject.exporter.problem.isEmpty }
    subject.exporter.end(by: .now() + 600)
    #expect(try await subject.result() == nil)
    #expect(subject.bodies.count == 2)
  }

  @Test func aShutdownEndsAnExportAtItsDeadline() async throws {
    let subject = Subject(ManualTransport())
    subject.export([1], token)
    try await eventually { subject.bodies.count == 1 }
    let start = Clock.monotonic()
    subject.exporter.end(by: .now() + 0.2)
    #expect(try await subject.result() == .timedOut(reason: ""))
    #expect(Clock.monotonic() - start >= 200_000_000 && subject.transport.cancelled == 1)
    subject.export([2], token)
    #expect(try await subject.result() == .timedOut(reason: ""))
    #expect(subject.bodies == [[1]], "there is no time for another one")
    subject.transport.answer(ok)
  }

  @Test func aShutdownWaitsForNoRetryButTheOneTheCollectorNamed() async throws {
    let subject = Subject(ManualTransport(.failed("x"), ok), first: 600)
    subject.export([1], token)
    try await eventually { !subject.exporter.problem.isEmpty }
    let end = DispatchTime.now() + 600
    subject.exporter.end(by: end)
    #expect(try await subject.result() == nil)
    #expect(subject.transport.sent.last?.request.deadline == end && subject.bodies.count == 2)

    // It gives up at once when the collector wants to wait for longer than there is time.
    let throttled = Subject(ManualTransport(reply(503, retryAfter: "5000"), ok))
    throttled.export([1], token)
    try await eventually { !throttled.exporter.problem.isEmpty }
    throttled.exporter.end(by: .now() + 600)
    #expect(try await throttled.result() == .timedOut(reason: "the collector answered 503"))
    #expect(throttled.bodies.count == 1)
  }

  @Test func aRequestOfAShutdownHasItsDeadline() async throws {
    let subject = Subject(ManualTransport(ok))
    let end = DispatchTime.now() + 3
    subject.exporter.end(by: end)
    subject.export([1], token)
    #expect(try await subject.result() == nil)
    #expect(subject.transport.sent.first?.request.deadline == end)
  }

  @Test(
    arguments: [
      ("0", 0), ("120", 120), (" 7 ", 7), ("Sun, 06 Nov 1994 08:49:37 GMT", 37), ("Sunday, 06-Nov-94 08:49:37 GMT", 37),
      ("Sun Nov  6 08:49:37 1994", 37), ("Sat, 05 Nov 1994 08:49:37 GMT", 0), ("-1", nil), ("1.5", nil), ("", nil),
      ("soon", nil), ("+5", nil),
    ] as [(String, Double?)])
  func readsRetryAfter(_ header: String, _ want: Double?) {
    #expect(retryAfter(header, now: Date(timeIntervalSince1970: 784_111_740)) == want)
  }
}
