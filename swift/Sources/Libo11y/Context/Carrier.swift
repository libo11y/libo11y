import Libo11yPolicy

extension Telemetry {
  /// The context of an operation that handed work to a queue, outbox or scheduler.
  /// Store its description with the work and read it with `init(_:)` at the consumer.
  public struct Carrier: Sendable, CustomStringConvertible {
    public static let maximumByteCount = 32 * 1024
    public struct Invalid: Error, Sendable {}

    private let origin: SpanContext?
    private let header: String
    fileprivate let baggageProvenance: Provenance
    private let trace: String
    private let text: String

    public var spanContext: SpanContext? { origin?.provenance.isRetired == false ? origin : nil }
    public var isEmpty: Bool { spanContext == nil }
    public var description: String {
      guard !isEmpty else { return "" }
      return baggageProvenance.isRetired ? trace : text
    }
    public var traceparent: String { spanContext.map(TraceContextPropagator.traceparent) ?? "" }
    public var tracestate: String { spanContext?.traceState.description ?? "" }
    public var baggage: String { isEmpty || baggageProvenance.isRetired ? "" : header }

    public init() { (origin, header, baggageProvenance, trace, text) = (nil, "", Provenance(), "", "") }

    init(_ context: SpanContext, state: String, baggage: String, baggageProvenance: Provenance = Provenance()) {
      let parent = "traceparent=" + TraceContextPropagator.traceparent(of: context)
      let oversized = baggage.utf8.count > Self.maximumByteCount
      var bag = oversized ? "" : baggage
      var prefix = bag.isEmpty ? "" : "baggage=" + Self.escape(bag) + "&"
      var suffix = state.isEmpty || state.utf8.count > Self.maximumByteCount ? "" : "&tracestate=" + Self.escape(state)
      if oversized || prefix.utf8.count + parent.utf8.count + suffix.utf8.count > Self.maximumByteCount { suffix = "" }
      if prefix.utf8.count + parent.utf8.count > Self.maximumByteCount { (prefix, bag) = ("", "") }
      trace = parent + suffix
      text = prefix + trace
      header = bag
      self.baggageProvenance = bag.isEmpty ? Provenance() : baggageProvenance
      origin = SpanContext(
        traceID: context.traceID, spanID: context.spanID, flags: context.flags,
        traceState: suffix.isEmpty ? TraceState() : TraceState(header: state) ?? TraceState(),
        isRemote: true, provenance: context.provenance)
    }

    /// The first value of each key counts. Even ignored parameters must have valid escapes.
    public init(_ text: String) throws(Invalid) {
      if text.isEmpty { self.init(); return }
      guard text.utf8.count <= Self.maximumByteCount, !text.utf8.contains(UInt8(ascii: ";")) else { throw Invalid() }
      var fields: [String: String] = [:]
      for pair in text.utf8.split(separator: UInt8(ascii: "&")) {
        let parts = pair.split(separator: UInt8(ascii: "="), maxSplits: 1, omittingEmptySubsequences: false)
        guard let key = Self.decode(parts[0]), let value = Self.decode(parts.count > 1 ? parts[1] : pair.prefix(0))
        else { throw Invalid() }
        if fields[key] == nil { fields[key] = value }
      }
      let state = TraceState(header: fields["tracestate"] ?? "") ?? TraceState()
      guard let parent = fields["traceparent"],
        let origin = TraceContextPropagator.spanContext(traceparent: parent, state)
      else { throw Invalid() }
      self.init(origin, state: state.description, baggage: Baggage.validHeader(fields["baggage"] ?? ""))
    }

    private static func decode(_ bytes: Substring.UTF8View) -> String? {
      percentDecode(Array(bytes), query: true)
    }

    /// The unescaped byte set and space handling of Go's url.QueryEscape.
    private static func escape(_ text: String) -> String {
      let digits = Array("0123456789ABCDEF".utf8)
      var bytes: [UInt8] = []
      for byte in text.utf8 {
        switch byte {
        case 65...90, 97...122, 48...57, 45, 46, 95, 126: bytes.append(byte)
        case 32: bytes.append(43)
        default: bytes += [37, digits[Int(byte >> 4)], digits[Int(byte & 15)]]
        }
      }
      return String(decoding: bytes, as: UTF8.self)
    }
  }

  /// Captures W3C trace context even if the application uses a different propagator.
  /// Only baggage that the configured propagators would send may leave the process.
  public func capture() -> Carrier {
    guard !isDisabled, isRunning, let context = currentContext, var origin = context.spanContext else {
      return Carrier()
    }
    let outbound = propagators.filter(.init(spanContext: origin, baggage: context.baggage))
    var baggage = ""
    propagators.inject(outbound) { field, value in
      if field.lowercased() == "baggage" { baggage = value }
    }
    // A foreign baggage grant can end without invalidating the producer's trace or its links.
    origin.provenance.add(context.token)
    return Carrier(
      origin, state: origin.traceState.description, baggage: baggage, baggageProvenance: outbound.baggage.provenance)
  }

  /// Starts a new trace with one link per producer. Later baggage replaces earlier values.
  public func withLinkedSpan<Result>(
    _ name: String, from sources: [Carrier], kind: Span.Kind = .consumer,
    attributes: [String: AttributeValue] = [:], _ body: (Span) throws -> Result
  ) rethrows -> Result {
    let (merged, links) = linked(sources)
    return try withBaggage(merged) {
      try withSpan(name, kind: kind, parent: .none, attributes: attributes, links: links, body)
    }
  }

  public nonisolated(nonsending) func withLinkedSpan<Result>(
    _ name: String, from sources: [Carrier], kind: Span.Kind = .consumer,
    attributes: [String: AttributeValue] = [:], _ body: nonisolated(nonsending) (Span) async throws -> Result
  ) async rethrows -> Result {
    let (merged, links) = linked(sources)
    return try await withBaggage(merged) {
      try await withSpan(name, kind: kind, parent: .none, attributes: attributes, links: links, body)
    }
  }

  private func linked(_ sources: [Carrier]) -> (Baggage, [Span.Link]) {
    struct ID: Hashable { let trace: TraceID; let span: SpanID }
    var seen = Set<ID>()
    var links: [Span.Link] = []
    var merged = baggage
    for source in sources {
      guard let origin = source.spanContext else { continue }
      if seen.insert(ID(trace: origin.traceID, span: origin.spanID)).inserted { links.append(.init(to: origin)) }
      var restored = Baggage(header: source.baggage)
      restored.provenance = origin.provenance
      restored.provenance.add(source.baggageProvenance)
      merged.merge(restored)
    }
    return (merged, links)
  }
}
