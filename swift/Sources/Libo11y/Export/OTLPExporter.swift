import Dispatch
import Foundation

/// Sends batches to a collector as OTLP over HTTP, and tries again what the collector may take later.
///
/// Its state belongs to `queue`.
final class OTLPExporter<Item: Sendable>: TelemetryExporter, @unchecked Sendable {
  /// How long to wait before each further try. The numbers are those of OpenTelemetry's Go exporter.
  struct Retry {
    var first: Double = 5
    var factor = 1.5
    var longest: Double = 30
    /// Gives a number from 0 to 1, for a wait between half of the interval and one and a half of it.
    var random: () -> Double = { .random(in: 0...1) }
  }

  private struct Body {
    let bytes: [UInt8]
    let isCompressed: Bool
  }

  /// A batch on its way.
  private struct Export {
    var batch: [Recorded<Item>]
    let deadline: DispatchTime
    let completion: @Sendable (Result<Void, any Error>) -> Void
    /// The bytes of `batch`, until an item loses its permission.
    var body: Body?
    var interval: Double
    var lastFailure: Telemetry.ExportError?
    /// Cancels the request that is on its way, or nil while the export waits.
    var cancel: (@Sendable () -> Void)?
    /// The collector wants no other try before this.
    var earliest: DispatchTime?
    /// Ends the wait for the end of a permission.
    let forget: @Sendable () -> Void
  }

  private let configuration: ExporterConfiguration
  private let transport: any HTTPTransport
  private let encode: @Sendable ([Item]) -> [UInt8]
  private let retry: Retry
  private let report: @Sendable (any Error) -> Void
  let queue = DispatchQueue(label: "ing.o11y.libo11y.export", qos: .utility)
  private var current: Export?
  /// The number of the request or wait that counts, over all exports. An answer to an earlier one says nothing.
  private var step = 0
  /// Ends the timer of the wait for the next try.
  private var endWait: (@Sendable () -> Void)?
  /// Ends the timers of the shutdown.
  private var endTimers: [@Sendable () -> Void] = []
  /// The deadline of the shutdown. Whoever sets it does not wait for `queue`, which can be busy with encoding.
  private let shutdownDeadline = Lock<DispatchTime?>(nil)
  /// The last failure of the current export, for any thread.
  private let lastProblem = Lock("")

  init(
    _ configuration: ExporterConfiguration, _ transport: any HTTPTransport, retry: Retry = Retry(),
    report: @escaping @Sendable (any Error) -> Void, encode: @escaping @Sendable ([Item]) -> [UInt8]
  ) {
    self.configuration = configuration
    self.transport = transport
    self.encode = encode
    self.retry = retry
    self.report = report
  }

  func export(_ batch: [Recorded<Item>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void) {
    queue.async { [self] in
      // The gate of another handle tells only this.
      let forget = RecordingToken.whenRetired(batch.lazy.map(\.token)) { [weak self] in self?.discard() }
      current = Export(
        batch: batch, deadline: .now() + .nanoseconds(Int(configuration.timeout)), completion: completion,
        interval: retry.first, forget: forget)
      send()
    }
  }

  func discard() {
    queue.async { [self] in
      guard forgetRetired() else { return }
      if let cancel = current?.cancel {
        // Its answer comes as `cancelled`, and then the rest of the batch goes out.
        cancel()
      } else if current?.batch.isEmpty == true {
        finish(.success(()))
      }
    }
  }

  /// Removes the items that have lost their permission from the export, and says whether there were any.
  private func forgetRetired() -> Bool {
    guard let batch = current?.batch, batch.contains(where: \.token.isRetired) else { return false }
    current?.batch = batch.filter { !$0.token.isRetired }
    current?.body = nil
    return true
  }

  /// When `export` has to be over.
  private func deadline(of export: Export) -> DispatchTime {
    min(export.deadline, shutdownDeadline.withLock { $0 } ?? export.deadline)
  }

  func stop(by deadline: DispatchTime, latest: DispatchTime) {
    shutdownDeadline.withLock { $0 = deadline }
    queue.async { [self] in
      endTimers += [
        queue.async(atDeadline: deadline) { [weak self] in self?.current?.cancel?() },
        // The answer of the transport can still be that the collector has decided, but nobody waits longer.
        queue.async(atDeadline: latest) { [weak self] in
          if let self { finish(.failure(timedOut)) }
        },
      ]
      // There is no time left for a long wait, unless the collector asked for it.
      guard let export = current, export.cancel == nil else { return }
      let earliest = export.earliest ?? .now()
      if earliest >= deadline { finish(.failure(timedOut)) } else { send(at: earliest) }
    }
  }

  func abandon() {
    shutdownDeadline.withLock { $0 = .now() }
    queue.async { [self] in
      current?.cancel?()
      finish(.failure(timedOut))
      for end in endTimers { end() }
      endTimers = []
    }
  }

  var problem: String { lastProblem.withLock { $0 } }

  private var timedOut: Telemetry.ExportError {
    .timedOut(reason: current?.lastFailure?.description ?? "")
  }

  private func finish(_ result: Result<Void, Telemetry.ExportError>) {
    guard let export = current else { return }
    current = nil
    step += 1
    endWait?()
    endWait = nil
    lastProblem.withLock { $0 = "" }
    export.forget()
    export.completion(result.mapError { $0 })
  }

  private func send() {
    _ = forgetRetired()
    guard var export = current else { return }
    guard !export.batch.isEmpty else { return finish(.success(())) }
    guard DispatchTime.now() < deadline(of: export) else { return finish(.failure(timedOut)) }
    let body = export.body ?? self.body(export.batch)
    export.body = body
    // Encoding takes time, and a shutdown can have begun meanwhile.
    let deadline = deadline(of: export)
    guard DispatchTime.now() < deadline else { return finish(.failure(timedOut)) }
    step += 1
    let tokens = export.batch.map(\.token).filter(\.canRetire)
    // A busy transport can come to the request late, when a shutdown has begun and ended.
    let mayGoOn = { @Sendable [shutdownDeadline] in
      !tokens.contains { $0.isRetired } && shutdownDeadline.withLock { $0.map { .now() < $0 } ?? true }
    }
    let request = HTTPRequest(
      url: configuration.url, headers: headers(body), body: body.bytes,
      certificateAuthority: configuration.certificateAuthority, clientCertificate: configuration.clientCertificate,
      proxy: configuration.proxy, deadline: deadline,
      mayGoOn: mayGoOn)
    // The answer goes through the queue, so it never comes before `cancel` is stored.
    export.cancel = transport.send(request) { [self, step] outcome in queue.async { self.receive(outcome, step) } }
    current = export
  }

  private func body(_ batch: [Recorded<Item>]) -> Body {
    let plain = encode(batch.map(\.item))
    guard configuration.compresses, let compressed = Gzip.compress(plain) else {
      return Body(bytes: plain, isCompressed: false)
    }
    return Body(bytes: compressed, isCompressed: true)
  }

  private func headers(_ body: Body) -> [ExporterConfiguration.Header] {
    var headers = configuration.headers
    headers.append(.init(name: "Content-Type", value: "application/x-protobuf"))
    headers.append(.init(name: "User-Agent", value: "libo11y-swift/\(libo11yVersion)"))
    if body.isCompressed { headers.append(.init(name: "Content-Encoding", value: "gzip")) }
    return headers
  }

  private func receive(_ outcome: HTTPOutcome, _ step: Int) {
    guard step == self.step else { return }
    current?.cancel = nil
    _ = forgetRetired()
    // Nothing is left to be sent again, whatever the collector says.
    if current?.batch.isEmpty == true { return finish(.success(())) }
    switch outcome {
    case .reply(let reply) where (200..<300).contains(reply.status):
      // What the collector refuses is lost, so it is a failure, but trying again would only repeat the rest.
      guard !reply.isCut, let partial = PartialSuccess(reply.body) else { return finish(.success(())) }
      let error = Telemetry.ExportError.partiallyRejected(count: partial.rejected, message: shown(partial.message))
      if partial.rejected > 0 { return finish(.failure(error)) }
      report(error)
      finish(.success(()))
    case .reply(let reply):
      let failure = Telemetry.ExportError.rejected(status: reply.status, message: shown(message(in: reply)))
      guard [408, 429, 502, 503, 504].contains(reply.status) else { return finish(.failure(failure)) }
      waitAndSend(after: failure, throttle: reply.retryAfter.flatMap { retryAfter($0, now: Date()) })
    case .failed(let reason): waitAndSend(after: .unreachable(reason: reason), throttle: nil)
    case .timedOut(let reason):
      finish(.failure(.timedOut(reason: current?.lastFailure?.description ?? reason)))
    case .cancelled:
      // A grant has ended, and the rest of the batch goes out without it. Nothing else cancels a request
      // that still counts, except a transport that has stopped.
      if current?.body == nil { send() } else { finish(.failure(timedOut)) }
    }
  }

  private func waitAndSend(after failure: Telemetry.ExportError, throttle: Double?) {
    guard var export = current else { return }
    let wait = max(export.interval * (0.5 + retry.random()), throttle ?? 0)
    export.interval = min(export.interval * retry.factor, retry.longest)
    export.lastFailure = failure
    lastProblem.withLock { $0 = failure.description }
    // A year is longer than any deadline, and a larger number could overflow.
    let time = DispatchTime.now() + min(wait, 31_536_000)
    export.earliest = throttle.map { .now() + min($0, 31_536_000) }
    current = export
    guard time < deadline(of: export) else { return finish(.failure(failure)) }
    send(at: time)
  }

  private func send(at time: DispatchTime) {
    step += 1
    endWait?()
    endWait = queue.async(atDeadline: time) { [weak self, step] in if let self, step == self.step { send() } }
  }
}

/// The seconds in a `Retry-After` header, which are a number or a date. Returns nil when they are neither.
func retryAfter(_ header: String, now: Date) -> Double? {
  let text = trimmed(header)
  if !text.isEmpty, text.utf8.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }) {
    return Double(text)
  }
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "en_US_POSIX")
  formatter.timeZone = TimeZone(secondsFromGMT: 0)
  // The form of today, and the two that a recipient must still read (RFC 9110, section 5.6.7).
  for format in ["EEE, dd MMM yyyy HH:mm:ss 'GMT'", "EEEE, dd-MMM-yy HH:mm:ss 'GMT'", "EEE MMM d HH:mm:ss yyyy"] {
    formatter.dateFormat = format
    if let date = formatter.date(from: text) { return max(date.timeIntervalSince(now), 0) }
  }
  return nil
}

/// What a collector says about a request that it refused: the message of a `google.rpc.Status`, or text.
private func message(in reply: HTTPReply) -> String {
  var reader = ProtobufReader(reply.body[...])
  var message = ""
  do {
    while let (field, value) = try reader.next() {
      switch (field, value) {
      case (1, .varint), (3, .bytes): break
      case (2, .bytes(let text)): message = String(decoding: text, as: UTF8.self)
      // Many short texts have the form of some message, but no text begins with a field of a status.
      default: throw ProtobufReader.Malformed()
      }
    }
    return message
  } catch {
    // What came of a status before the connection was lost says enough.
    return reply.isCut && !message.isEmpty ? message : String(decoding: reply.body, as: UTF8.self)
  }
}

extension OTLPExporter {
  /// What an error shows of the text of a collector: the first 256 characters, on one line and without control
  /// characters. A collector can repeat the request, so a text with a part of a secret is not shown.
  private func shown(_ text: String) -> String {
    if configuration.repeatsSecret(text) { return "the answer repeats a secret and is not shown" }
    let visible = text.unicodeScalars.lazy.map { $0.properties.generalCategory == .control ? " " : $0 }
    return trimmed(String(String.UnicodeScalarView(visible.prefix(256))))
  }
}
