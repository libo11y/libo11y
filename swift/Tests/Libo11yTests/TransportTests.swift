import CLibo11yCurl
import CLibo11yTestStart
import Dispatch
import Foundation
import Libo11yTesting
import Testing

@testable import Libo11y

@Test func thisPlatformCanExport() {
  #if os(Linux)
    // swift-curl-host_test.sh covers what happens when an old libcurl starts too late. Thread Sanitizer has a
    // thread before main, so there it does.
    let problem = TransportProblem.start()
    #expect(problem == nil || problem == .startedTooLate)
    #expect(libo11y_curl_start().rawValue == UInt32(libo11y_test_start_state()), "asking again changes nothing")
    #expect((libo11y_curl_start() == LIBO11Y_CURL_READY) == (problem == nil))
  #else
    #expect(libo11y_curl_start() == LIBO11Y_CURL_UNUSED)
    #expect(TransportProblem.start() == nil)
  #endif
}

/// The transport of this platform.
private func makeTransport(certificateAuthority: String? = nil) throws -> any HTTPTransport {
  #if os(Linux)
    return try #require(CurlTransport())
  #else
    return URLSessionTransport(anchors: certificateAuthority.flatMap { PEMBlock.read($0).flatMap(Anchors.init) })
  #endif
}

/// The time is long, because a busy machine can hold a test up for more than 20 seconds before it goes on.
private func request(
  _ url: String, body: [UInt8] = [1, 2, 3], headers: [ExporterConfiguration.Header] = [],
  certificateAuthority: String? = nil, clientCertificate: ExporterConfiguration.ClientCertificate? = nil,
  proxy: String? = nil, timeout: Double = 600, _ mayGoOn: @escaping @Sendable () -> Bool = { true }
) -> HTTPRequest {
  HTTPRequest(
    url: url, headers: headers, body: body, certificateAuthority: certificateAuthority,
    clientCertificate: clientCertificate, proxy: proxy, deadline: .now() + timeout, mayGoOn: mayGoOn)
}

extension HTTPTransport {
  /// Sends a request and waits for how it ended.
  fileprivate func outcome(_ request: HTTPRequest) async -> HTTPOutcome {
    await withCheckedContinuation { continuation in _ = send(request) { continuation.resume(returning: $0) } }
  }

  fileprivate func stop(within seconds: Double = 10) async -> Bool {
    await withCheckedContinuation { continuation in stop(by: .now() + seconds) { continuation.resume(returning: $0) } }
  }
}

extension HTTPOutcome {
  fileprivate var isFailure: Bool { if case .failed(let reason) = self { !reason.isEmpty } else { false } }
  fileprivate var isTimeout: Bool { if case .timedOut(let reason) = self { !reason.isEmpty } else { false } }
  fileprivate var reply: HTTPReply? { if case .reply(let reply) = self { reply } else { nil } }
}

/// Only with an old libcurl under Thread Sanitizer this is false.
let canExport = TransportProblem.start() == nil

@Suite(.enabled(if: canExport)) struct TransportTests {
  @Test func sendsAPost() async throws {
    let server = try TestServer { index, _ in
      [.send(TestServer.reply(200, index == 0 ? "hello" : "", headers: "Retry-After:  7 \r\n"))]
    }
    defer { server.stop() }
    let transport = try makeTransport()
    let body = (0..<1_200_000).map { UInt8(truncatingIfNeeded: $0 &* 7 >> 3) }
    let headers = [("Content-Type", "application/x-protobuf"), ("User-Agent", "me/1"), ("K", "a b=c"), ("Empty", "")]
      .map { ExporterConfiguration.Header(name: $0.0, value: $0.1) }
    let outcome = await transport.outcome(request(server.url + "/v1/x?k=a%20b", body: body, headers: headers))
    #expect(outcome == .reply(.init(status: 200, retryAfter: "7", body: Array("hello".utf8))))
    let sent = try #require(server.requests.first)
    #expect(sent.head.hasPrefix("POST /v1/x?k=a%20b HTTP/1.1\r\n") && sent.body == body)
    for (name, value) in headers.map({ ($0.name, $0.value) }) { #expect(sent.header(name) == value, "\(name)") }
    #expect(["*", nil].contains(sent.header("Accept-Language")))
    #expect(sent.header("Expect") == nil && sent.header("Transfer-Encoding") == nil && sent.header("Cookie") == nil)

    // The connection is used again, also for an empty body.
    #expect(await transport.outcome(request(server.url, body: [])).reply?.status == 200)
    #expect(server.requests.last?.body == [] && server.requests.last?.header("Content-Length") == "0")
    #expect(server.connectionCount == 1)
    #expect(await transport.stop())
  }

  @Test func followsNoRedirect() async throws {
    let other = try TestServer("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
    defer { other.stop() }
    let server = try TestServer { [url = other.url] _, _ in
      // `URLSession` knows of an answer only once the first byte of its body is here.
      [.send(Array("HTTP/1.1 307 X\r\nLocation: \(url)\r\nContent-Length: 1000000\r\n\r\nabc".utf8)), .hang]
    }
    defer { server.stop() }
    let outcome = try await makeTransport().outcome(request(server.url))
    #expect(outcome.reply?.status == 307 && other.requests.isEmpty)
  }

  @Test(arguments: [200, 503]) func readsNoReplyToItsEnd(_ status: Int) async throws {
    let server = try TestServer { _, _ in
      [
        .send(Array("HTTP/1.1 \(status) X\r\nContent-Length: 100000000\r\n\r\n".utf8)),
        .send([UInt8](repeating: 65, count: 200_000)), .hang,
      ]
    }
    defer { server.stop() }
    let reply = try await makeTransport().outcome(request(server.url)).reply
    #expect(reply?.status == status && reply?.isCut == true && reply?.body.count == 65_536)
  }

  /// The collector has decided, whatever happens to the rest of its answer.
  @Test(arguments: [TestServer.Action.close, .hang]) func theStatusDecides(_ ending: TestServer.Action) async throws {
    let server = try TestServer { _, _ in
      [.send(Array("HTTP/1.1 200 X\r\nContent-Length: 10\r\n\r\nabc".utf8)), .pause(0.05), ending]
    }
    defer { server.stop() }
    let outcome = try await makeTransport().outcome(request(server.url, timeout: 5))
    #expect(outcome.reply?.status == 200 && outcome.reply?.isCut == true, "\(outcome)")
  }

  /// The collector has decided before libo11y ends the request.
  @Test func theStatusDecidesAlsoWhenARequestIsCancelled() async throws {
    let isAnswered = Lock(false)
    let server = try TestServer { _, _ in
      let answer = "HTTP/1.1 200 X\r\nContent-Type: application/x-protobuf\r\nContent-Length: 100\r\n\r\nabc"
      isAnswered.withLock { $0 = true }
      return [.send(Array(answer.utf8)), .hang]
    }
    defer { server.stop() }
    let transport = try makeTransport()
    for isStop in [false, true] {
      isAnswered.withLock { $0 = false }
      let outcomes = Lock<[HTTPOutcome]>([])
      let cancel = transport.send(request(server.url, timeout: 600)) { outcome in
        outcomes.withLock { $0.append(outcome) }
      }
      try await eventually { isAnswered.withLock { $0 } }
      try await Task.sleep(nanoseconds: 1_000_000_000)
      if isStop { #expect(await transport.stop()) } else { cancel() }
      try await eventually { outcomes.withLock { $0.count } == 1 }
      #expect(outcomes.withLock { $0.first?.reply?.status } == 200, "\(isStop)")
    }
  }

  @Test func readsAPaddedRetryAfter() async throws {
    let server = try TestServer { index, _ in
      let values = [
        String(repeating: " ", count: 300) + "120 \t", String(repeating: "9", count: 300),
        String(repeating: "0", count: 300) + "120", String(repeating: "0", count: 300),
        String(repeating: "9", count: 300) + " apples",
      ]
      return [.send(TestServer.reply(503, headers: "Retry-After:\(values[index])\r\n"))]
    }
    defer { server.stop() }
    let transport = try makeTransport()
    #expect(await transport.outcome(request(server.url)).reply?.retryAfter == "120")
    let long = await transport.outcome(request(server.url)).reply?.retryAfter
    #expect(long.flatMap { retryAfter($0, now: Date()) } ?? 0 > 1e100)
    let zeros = await transport.outcome(request(server.url)).reply?.retryAfter
    #expect(zeros.flatMap { retryAfter($0, now: Date()) } == 120)
    let zero = await transport.outcome(request(server.url)).reply?.retryAfter
    #expect(zero.flatMap { retryAfter($0, now: Date()) } == 0)
    let nonsense = await transport.outcome(request(server.url)).reply?.retryAfter
    #expect(nonsense.flatMap { retryAfter($0, now: Date()) } == nil)
  }

  /// The transport can be busy while a shutdown begins and ends, with a request that it has taken already.
  @Test func startsNothingAfterAShutdown() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let transport = try makeTransport()
    // The connection is there already, so a request would go out at once.
    #expect(await transport.outcome(request(server.url)).reply?.status == 200)
    let (asked, answers) = (Lock(0), (0..<2).map { _ in DispatchSemaphore(value: 0) })
    /// Holds the transport up until the test goes on.
    func block(_ number: Int) {
      let blocking = request(server.url, body: []) {
        asked.withLock { $0 = max($0, number + 1) }
        answers[number].wait()
        answers[number].signal()
        return false
      }
      _ = transport.send(blocking) { _ in }
    }
    block(0)
    try await eventually { asked.withLock { $0 } == 1 }
    block(1)
    let results = Lock(0)
    let exporter = OTLPExporter<UInt8>(.init(url: server.url), transport) { _ in
    } encode: {
      $0
    }
    exporter.export([.init(item: 8, token: try #require(RecordingGate.alwaysOpen().token))]) { result in
      if case .failure = result { results.withLock { $0 += 1 } }
    }
    exporter.queue.sync {}
    answers[0].signal()
    try await eventually { asked.withLock { $0 } == 2 }
    exporter.stop(by: .now() + 0.05, latest: .now() + 0.1)
    try await eventually { results.withLock { $0 } == 1 }
    answers[1].signal()
    #expect(await transport.outcome(request(server.url, body: [9])).reply?.status == 200)
    #expect(server.requests.map(\.body) == [[1, 2, 3], [9]])
  }

  @Test func startsNothingAfterAStop() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let transport = try makeTransport()
    #expect(await transport.outcome(request(server.url)).reply?.status == 200)
    let (asked, answers) = (Lock(0), (0..<2).map { _ in DispatchSemaphore(value: 0) })
    let outcomes = Lock<[HTTPOutcome]>([])
    /// Holds the transport up until the test goes on.
    func block(_ number: Int) {
      let blocking = request(server.url) {
        asked.withLock { $0 = max($0, number + 1) }
        answers[number].wait()
        answers[number].signal()
        return false
      }
      _ = transport.send(blocking) { _ in }
    }
    func send() {
      _ = transport.send(request(server.url)) { outcome in outcomes.withLock { $0.append(outcome) } }
    }
    block(0)
    try await eventually { asked.withLock { $0 } == 1 }
    // The transport takes these together. One is ready to go out when the stop comes, and one waits.
    send()
    block(1)
    send()
    answers[0].signal()
    try await eventually { asked.withLock { $0 } == 2 }
    let hasStopped = Lock<Bool?>(nil)
    transport.stop(by: .now() + 60) { hasEnded in hasStopped.withLock { $0 = hasEnded } }
    answers[1].signal()
    try await eventually { hasStopped.withLock { $0 } == true }
    #if os(Linux)
      #expect(outcomes.withLock { $0 } == [.cancelled, .cancelled] && server.requests.count == 1)
    #else
      // `URLSession` sends the first one on a thread of its own, so it can have an answer.
      #expect(outcomes.withLock { $0.contains(.cancelled) && $0.count == 2 } && server.requests.count <= 2)
    #endif
  }

  @Test func aProvisionalStatusDecidesNothing() async throws {
    let early = Array("HTTP/1.1 100 Continue\r\nRetry-After: 5\r\n\r\n".utf8)
    let server = try TestServer { index, _ in
      index == 0 ? [.send(early), .send(TestServer.reply(204))] : [.send(early), .close]
    }
    defer { server.stop() }
    let transport = try makeTransport()
    #expect(await transport.outcome(request(server.url)) == .reply(.init(status: 204)))
    #expect(await transport.outcome(request(server.url)).isFailure)
  }

  @Test func saysWhyThereIsNoReply() async throws {
    let transport = try makeTransport()
    #expect(await transport.outcome(request("http://127.0.0.1:\(try unusedPort())")).isFailure)
    #expect(await transport.outcome(request("http://name.invalid", timeout: 60)).isFailure)
    let server = try TestServer { index, _ in index == 0 ? [.close] : [.send(Array("nonsense\r\n\r\n".utf8)), .close] }
    defer { server.stop() }
    #expect(await transport.outcome(request(server.url)).isFailure)
    #expect(await transport.outcome(request(server.url)).isFailure, "an answer that is not HTTP")
  }

  @Test func keepsTheDeadline() async throws {
    let server = try TestServer { _, _ in [.hang] }
    defer { server.stop() }
    let transport = try makeTransport()
    let start = Clock.monotonic()
    #expect(await transport.outcome(request(server.url, timeout: 0.3)).isTimeout)
    let duration = Clock.monotonic() - start
    #expect(duration >= 290_000_000)
    let count = server.connectionCount
    #expect(await transport.outcome(request(server.url, timeout: -1)).isTimeout)
    #expect(server.connectionCount == count)
  }

  /// A cancellation counts from before the request starts until after it has ended.
  @Test func cancels() async throws {
    let server = try TestServer { _, _ in [.hang] }
    defer { server.stop() }
    let transport = try makeTransport()
    for pause in [0, 0.001, 0.2] {
      let outcomes = Lock<[HTTPOutcome]>([])
      let cancel = transport.send(request(server.url)) { outcome in outcomes.withLock { $0.append(outcome) } }
      try await Task.sleep(nanoseconds: UInt64(pause * 1e9))
      cancel()
      cancel()
      try await eventually { outcomes.withLock { $0 } == [.cancelled] }
      cancel()
    }
    let answering = try TestServer { _, _ in [.send(TestServer.reply(200))] }
    defer { answering.stop() }
    for _ in 0..<100 {
      let outcomes = Lock<[HTTPOutcome]>([])
      let cancel = transport.send(request(answering.url)) { outcome in outcomes.withLock { $0.append(outcome) } }
      try await Task.sleep(nanoseconds: .random(in: 0...1_000_000))
      cancel()
      try await eventually { outcomes.withLock { $0.count } == 1 }
    }
    #expect(await transport.outcome(request(answering.url)).reply?.status == 200)
  }

  @Test func aClosedGateStopsABody() async throws {
    // The server leaves most of the body in the connection until then.
    let goesOn = DispatchSemaphore(value: 0)
    let server = try TestServer(bodyLimit: 100_000) { _, _ in [.wait(goesOn), .hang] }
    defer { server.stop() }
    let transport = try makeTransport()
    #expect(await transport.outcome(request(server.url) { false }) == .cancelled)
    #expect(server.connectionCount == 0)
    // Consent ends while the body is on its way.
    let (outcomes, isOpen) = (Lock<[HTTPOutcome]>([]), Lock(true))
    let cancel = transport.send(
      request(server.url, body: [UInt8](repeating: 1, count: 50_000_000), timeout: 600) { isOpen.withLock { $0 } }
    ) { outcome in outcomes.withLock { $0.append(outcome) } }
    try await eventually { server.requests.count == 1 }
    isOpen.withLock { $0 = false }
    #if os(Linux)
      // libcurl asks before each part.
      _ = cancel
    #else
      cancel()
    #endif
    goesOn.signal()
    try await eventually { outcomes.withLock { $0 } == [.cancelled] }
  }

  /// A server may close a connection that nobody uses, and the next request finds out too late.
  @Test func usesANewConnectionWhenTheOldOneIsClosed() async throws {
    let server = try TestServer { _, _ in [.send(TestServer.reply(200)), .pause(0.05), .close] }
    defer { server.stop() }
    let transport = try makeTransport()
    for _ in 0..<5 {
      #expect(await transport.outcome(request(server.url)).reply?.status == 200)
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    #expect(server.connectionCount >= 5)
  }

  /// The server closes a connection while the next request is already on it.
  @Test func sendsAgainWhatAnOldConnectionLost() async throws {
    let server = try TestServer { index, _ in index == 1 ? [.close] : [.send(TestServer.reply(200))] }
    defer { server.stop() }
    let transport = try makeTransport()
    for _ in 0..<2 { #expect(await transport.outcome(request(server.url)).reply?.status == 200) }
    #expect(server.requests.count == 3 && server.requests.allSatisfy { $0.body == [1, 2, 3] })
  }

  @Test func stopsWhateverRuns() async throws {
    let server = try TestServer { _, _ in [.hang] }
    defer { server.stop() }
    let transport = try makeTransport()
    let outcomes = Lock<[HTTPOutcome]>([])
    for _ in 0..<5 { _ = transport.send(request(server.url)) { outcome in outcomes.withLock { $0.append(outcome) } } }
    try await eventually { server.requests.count >= 1 }
    async let (first, second) = (transport.stop(), transport.stop())
    let ended = await [first, second]
    #expect(ended == [true, true])
    #expect(outcomes.withLock { $0 } == [HTTPOutcome](repeating: .cancelled, count: 5))
    #expect(await transport.outcome(request(server.url)) == .cancelled)
    #expect(await transport.stop())
  }

  /// Without a stop, nothing waits, and what is on its way still ends.
  @Test func aDroppedTransportEndsItsRequests() async throws {
    let server = try TestServer { _, _ in [.hang] }
    defer { server.stop() }
    let outcomes = Lock<[HTTPOutcome]>([])
    for _ in 0..<3 {
      _ = try makeTransport().send(request(server.url)) { outcome in outcomes.withLock { $0.append(outcome) } }
    }
    try await eventually { outcomes.withLock { $0.count } == 3 }
    #expect(outcomes.withLock { $0 }.allSatisfy { $0 == .cancelled })
  }
}

#if os(Linux)
  /// Foundation of Swift 6.2.4 leaks memory when the thread has just ended and the file is empty.
  private func readStatus(_ path: String) -> String? {
    let file = open(path, O_RDONLY)
    guard file >= 0 else { return nil }
    defer { close(file) }
    var bytes = [UInt8](repeating: 0, count: 8192)
    let count = read(file, &bytes, bytes.count)
    return count > 0 ? String(decoding: bytes.prefix(count), as: UTF8.self) : nil
  }

  @Suite(.enabled(if: canExport)) struct CurlTests {
    /// One call to libcurl moves every request on, so a request can wait inside it for another one. The server hears of
    /// a request as soon as it has the headers.
    @Test(arguments: [true, false]) func startsNothingThatWaitedTooLong(_ closesGate: Bool) async throws {
      let isWarm = DispatchSemaphore(value: 0)
      let server = try TestServer(bodyLimit: 0) { index, _ in
        (index < 2 ? [.wait(isWarm)] : []) + [.send(TestServer.reply(200))]
      }
      defer { server.stop() }
      let transport = try makeTransport()
      // Two connections, so both requests can go out at once.
      async let one = transport.outcome(request(server.url, body: []))
      async let other = transport.outcome(request(server.url, body: []))
      try await eventually { server.requests.count == 2 }
      for _ in 0..<2 { isWarm.signal() }
      #expect(await [one, other].compactMap(\.reply?.status) == [200, 200])

      let (asked, goesOn, isOpen) = (Lock(0), DispatchSemaphore(value: 0), Lock(true))
      /// Holds the transport up when it asks for the `number`th time.
      func block(_ number: Int, _ calls: Lock<Int> = Lock(0)) -> @Sendable () -> Bool {
        {
          if calls.withLock({
            $0 += 1; return $0
          }) == number {
            asked.withLock { $0 += 1 }
            goesOn.wait()
          }
          return true
        }
      }
      let first = Lock<[HTTPOutcome]>([])
      _ = transport.send(request("http://127.0.0.1:1", block(1))) { outcome in first.withLock { $0.append(outcome) } }
      try await eventually { asked.withLock { $0 } == 1 }
      let outcomes = Lock<[HTTPOutcome]>([])
      _ = transport.send(request(server.url, block(2))) { outcome in first.withLock { $0.append(outcome) } }
      let late = request(server.url, timeout: closesGate ? 600 : 1) { isOpen.withLock { $0 } }
      _ = transport.send(late) { outcome in outcomes.withLock { $0.append(outcome) } }
      goesOn.signal()
      try await eventually { asked.withLock { $0 } == 2 }
      if closesGate { isOpen.withLock { $0 = false } } else { try await Task.sleep(nanoseconds: 1_100_000_000) }
      goesOn.signal()
      try await eventually { outcomes.withLock { $0.count } == 1 && first.withLock { $0.count } == 2 }
      #expect(outcomes.withLock { $0 } == [closesGate ? .cancelled : .timedOut("there was no time left")])
      // Then the server has read all that was sent.
      #expect(await transport.stop())
      try await eventually { server.openConnectionCount == 0 }
      #expect(server.requests.count == 3, "only the request that held the others up")
    }

    /// A server that goes away during an upload can make the system send SIGPIPE to the thread, which would end
    /// the process.
    @Test func theThreadTakesNoSignal() async throws {
      let signals = [SIGPIPE, SIGINT, SIGTERM]
      let made = Lock<CurlTransport?>(nil)
      // A thread begins with the signals of the one that starts it, and those of Dispatch block them.
      Thread {
        var set = sigset_t()
        sigemptyset(&set)
        for signal in signals { sigaddset(&set, signal) }
        pthread_sigmask(SIG_UNBLOCK, &set, nil)
        made.withLock { $0 = CurlTransport() }
      }.start()
      try await eventually { made.withLock { $0 != nil } }
      try await eventually {
        let tasks = (try? FileManager.default.contentsOfDirectory(atPath: "/proc/self/task")) ?? []
        let blocked = tasks.compactMap { task -> UInt64? in
          guard let status = readStatus("/proc/self/task/\(task)/status"),
            status.contains("Name:\tlibo11y-export\n"),
            let line = status.split(separator: "\n").first(where: { $0.hasPrefix("SigBlk:") })
          else { return nil }
          return UInt64(line.dropFirst(7).trimmingCharacters(in: .whitespaces), radix: 16)
        }
        return !blocked.isEmpty
          && blocked.allSatisfy { mask in signals.allSatisfy { mask & 1 << UInt64($0 - 1) != 0 } }
      }
      #expect(await made.withLock { $0 }?.stop() == true)
    }

    @Test func usesOnlyTheGivenProxy() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
      let proxy = try TestServer { _, _ in [.send(TestServer.reply(200, "proxy"))] }
      defer {
        server.stop()
        proxy.stop()
      }
      let transport = try makeTransport()
      let outcome = await transport.outcome(request("http://name.invalid/v1", proxy: proxy.url))
      #expect(outcome.reply?.body == Array("proxy".utf8))
      #expect(proxy.requests.first?.head.hasPrefix("POST http://name.invalid/v1 ") == true)
      setenv("http_proxy", proxy.url, 1)
      defer { unsetenv("http_proxy") }
      #expect(await transport.outcome(request(server.url)).reply?.body == [])
      setenv("no_proxy", "*", 1)
      defer { unsetenv("no_proxy") }
      #expect(await transport.outcome(request(server.url, proxy: proxy.url)).reply?.body == Array("proxy".utf8))
    }

    /// The answer of a proxy to CONNECT is not the collector's.
    @Test(
      arguments: [
        [.send(Array("HTTP/1.1 200 X\r\n\r\n".utf8)), .close], [.send(TestServer.reply(407)), .close], [.close],
        [.send(TestServer.reply(302, headers: "Retry-After: 1\r\n")), .close],
      ] as [[TestServer.Action]])
    func aTunnelIsNoAnswer(_ actions: [TestServer.Action]) async throws {
      let proxy = try TestServer { _, _ in actions }
      defer { proxy.stop() }
      let address = "http://me:secret@127.0.0.1:\(proxy.port)"
      let outcome = try await makeTransport().outcome(request("https://name.invalid", proxy: address))
      #expect(outcome.isFailure && !"\(outcome)".contains("secret"), "\(outcome)")
      #expect(proxy.requests.first?.head.hasPrefix("CONNECT ") == true)
    }

    @Test func aBrokenProxyShowsNoPassword() async throws {
      let long = String(repeating: "0", count: 300)
      for proxy in [
        "http://me:secret@127.0.0.1:x", "me:secret@name.invalid:1", "secret://a", "http://me:secret\(long)@a:x",
        "bad://me:secret@\(long)",
      ] {
        let outcome = try await makeTransport().outcome(request("http://name.invalid", proxy: proxy))
        #expect(!"\(outcome)".contains("secret") && outcome.isFailure, "\(outcome)")
      }
    }
  }
#endif

#if os(Linux) || os(macOS)
  /// Certificates from two authorities, made by the `openssl` program for this test run.
  private struct Certificates {
    let directory: URL

    static let made = Result { try Certificates() }

    private init() throws {
      directory = FileManager.default.temporaryDirectory.appendingPathComponent("libo11y-\(UUID().uuidString)")
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      func write(_ name: String, _ text: String) throws {
        try Data(text.utf8).write(to: URL(fileURLWithPath: path(name)))
      }
      try write("server.ext", "subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n")
      try write("client.ext", "extendedKeyUsage=clientAuth\n")
      try write(
        "ca.cnf", "[req]\ndistinguished_name=n\nx509_extensions=v\n[n]\n[v]\nbasicConstraints=critical,CA:TRUE\n")
      for name in ["ca", "other"] {
        try openssl(
          "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=\(name)", "-config",
          path("ca.cnf"), "-keyout", path("\(name).key"), "-out", path("\(name).crt"))
      }
      for name in ["server", "client"] {
        try openssl(
          "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=\(name)", "-config", path("ca.cnf"), "-keyout",
          path("\(name).key"), "-out", path("\(name).csr"))
        try openssl(
          "x509", "-req", "-in", path("\(name).csr"), "-CA", path("ca.crt"), "-CAkey", path("ca.key"),
          "-CAcreateserial", "-days", "30", "-extfile", path("\(name).ext"), "-out", path("\(name).crt"))
      }
      try openssl("rsa", "-aes256", "-passout", "pass:secret", "-in", path("client.key"), "-out", path("locked.key"))
    }

    func path(_ name: String) -> String { directory.appendingPathComponent(name).path }

    private func openssl(_ arguments: String...) throws {
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
      process.arguments = arguments
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      process.standardInput = FileHandle.nullDevice
      try process.run()
      process.waitUntilExit()
      try #require(process.terminationStatus == 0, "openssl \(arguments)")
    }
  }

  /// `openssl s_server`, which writes here what it decrypts and sends what it reads.
  private final class TLSServer {
    let port: UInt16
    private let process = Process()

    init(_ certificates: Certificates, needsClient: Bool = false) async throws {
      port = try unusedPort()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
      process.arguments =
        [
          "s_server", "-quiet", "-accept", "\(port)", "-cert", certificates.path("server.crt"), "-key",
          certificates.path("server.key"),
        ] + (needsClient ? ["-Verify", "1", "-verify_return_error", "-CAfile", certificates.path("ca.crt")] : [])
      let (input, output) = (Pipe(), Pipe())
      process.standardInput = input
      process.standardOutput = output
      process.standardError = FileHandle.nullDevice
      output.fileHandleForReading.readabilityHandler = { handle in
        // It serves one connection at a time, so each one ends after its answer.
        let text = handle.availableData
        if text.isEmpty { handle.readabilityHandler = nil }
        if text.range(of: Data("\r\n\r\n".utf8)) != nil {
          input.fileHandleForWriting.write(Data(TestServer.reply(200, headers: "Connection: close\r\n")))
        }
      }
      try process.run()
      try await eventually {
        guard let connection = try? connect(to: self.port) else { return false }
        close(connection)
        return true
      }
    }

    var url: String { "https://127.0.0.1:\(port)/" }

    deinit { process.terminate() }
  }

  @Suite(.serialized, .enabled(if: canExport)) struct TLSTests {
    @Test func trustsOnlyTheGivenAuthority() async throws {
      let certificates = try Certificates.made.get()
      let server = try await TLSServer(certificates)
      for (authority, isTrusted) in [("ca", true), ("other", false)] {
        let path = certificates.path("\(authority).crt")
        let transport = try makeTransport(certificateAuthority: path)
        let outcome = await transport.outcome(request(server.url, certificateAuthority: path))
        #expect(outcome.reply?.status == (isTrusted ? 200 : nil), "\(authority): \(outcome)")
        #expect(outcome.isFailure == !isTrusted)
        #expect(!isTrusted == "\(outcome)".contains("certificate"), "\(outcome)")
      }
      // The system does not know this authority.
      #expect(try await makeTransport().outcome(request(server.url)).isFailure)
    }

    #if canImport(Darwin)
      @Test func readsEveryCertificateOfAFile() throws {
        let made = try Certificates.made.get()
        let both = made.path("both.pem")
        let text = try ["ca.crt", "other.crt"].map { try String(contentsOfFile: made.path($0), encoding: .utf8) }
        try Data(("a comment\n" + text.joined()).utf8).write(to: URL(fileURLWithPath: both))
        #expect(PEMBlock.read(both).flatMap(Anchors.init)?.certificates.count == 2)
        // A sequence of DER that is no certificate.
        try Data((text[0] + "-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----\n").utf8)
          .write(to: URL(fileURLWithPath: both))
        #expect(PEMBlock.read(both).map { Anchors($0) == nil } == true)
      }

      /// Consent can end between the call and the moment when the session gets the request.
      @Test func asksAgainWhenItSends() async throws {
        let server = try TestServer { _, _ in [.send(TestServer.reply(200))] }
        defer { server.stop() }
        let isOpen = Lock(true)
        let transport = URLSessionTransport(anchors: nil)
        let (outcomes, leave) = (Lock<[HTTPOutcome]>([]), DispatchSemaphore(value: 0))
        transport.queue.async { leave.wait() }
        _ = transport.send(request(server.url) { isOpen.withLock { $0 } }) { outcome in
          outcomes.withLock { $0.append(outcome) }
        }
        isOpen.withLock { $0 = false }
        leave.signal()
        try await eventually { outcomes.withLock { $0 } == [.cancelled] }
        #expect(server.connectionCount == 0)
      }
    #else
      @Test func showsItsCertificate() async throws {
        let certificates = try Certificates.made.get()
        let server = try await TLSServer(certificates, needsClient: true)
        let transport = try makeTransport()
        func outcome(_ client: ExporterConfiguration.ClientCertificate?) async -> HTTPOutcome {
          await transport.outcome(
            request(server.url, certificateAuthority: certificates.path("ca.crt"), clientCertificate: client))
        }
        let key = certificates.path("client.key")
        #expect(await outcome(.init(certificate: certificates.path("client.crt"), key: key)).reply?.status == 200)
        #expect(await outcome(nil).isFailure)
        // OpenSSL asks for a password on the terminal unless it is told not to.
        let locked = certificates.path("locked.key")
        #expect(await outcome(.init(certificate: certificates.path("client.crt"), key: locked)).isFailure)
      }
    #endif
  }
#endif
