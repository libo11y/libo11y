extension Telemetry {
  /// What travels between services: the span that caused the work, and baggage.
  public struct Propagation: Sendable, Hashable {
    public var spanContext: SpanContext?
    public var baggage: Baggage

    public init(spanContext: SpanContext? = nil, baggage: Baggage = Baggage()) {
      self.spanContext = spanContext
      self.baggage = baggage
    }

    /// Whether a part of it came from a grant that has ended.
    var isRetired: Bool { spanContext?.provenance.isRetired == true || baggage.provenance.isRetired }
  }

  /// Writes a ``Propagation`` to headers and reads it back. libo11y has the W3C formats. Write one for
  /// another format.
  public protocol Propagator: Sendable {
    /// The headers it uses, in lowercase. libo11y removes them from a request that must not carry context.
    var fields: [String] { get }

    /// Calls `set` with the name and the value of each header.
    func inject(_ propagation: Propagation, set: (_ field: String, _ value: String) -> Void)

    /// Reads headers. `get` returns every value of a field, in order. Change `propagation` only for what
    /// the headers hold.
    func extract(_ get: (_ field: String) -> [String], into propagation: inout Propagation)
  }

  /// The W3C `traceparent` and `tracestate` headers.
  public struct TraceContextPropagator: Propagator {
    public init() {}

    public var fields: [String] { ["traceparent", "tracestate"] }

    public func inject(_ propagation: Propagation, set: (String, String) -> Void) {
      guard let context = propagation.spanContext, !context.provenance.isRetired else { return }
      if !context.traceState.isEmpty { set("tracestate", context.traceState.description) }
      // `set` is code of the application, which can end the grant.
      if !context.provenance.isRetired { set("traceparent", Self.traceparent(of: context)) }
    }

    public func extract(_ get: (String) -> [String], into propagation: inout Propagation) {
      guard let header = get("traceparent").first else { return }
      // A bad tracestate does not affect the traceparent. Several headers are one list.
      let state = Telemetry.TraceState(header: get("tracestate").joined(separator: ","))
      guard let context = Self.spanContext(traceparent: header, state ?? TraceState()) else { return }
      propagation.spanContext = context
    }

    /// The flags that this version of the format defines.
    private static let knownFlags = SpanContext.sampledFlag | SpanContext.randomFlag

    static func traceparent(of context: SpanContext) -> String {
      "00-\(context.traceID)-\(context.spanID)-0\(context.flags & knownFlags)"
    }

    static func spanContext(traceparent: String, _ state: TraceState) -> SpanContext? {
      let parts = traceparent.split(separator: "-", omittingEmptySubsequences: false)
      guard parts.count >= 4, let version = byte(parts[0]), version != 0xFF, let traceID = TraceID(hex: parts[1]),
        let spanID = SpanID(hex: parts[2]), let flags = byte(parts[3])
      else { return nil }
      // A later version can add parts and flags. This version has neither.
      if version == 0, parts.count > 4 || flags > knownFlags { return nil }
      return SpanContext(
        traceID: traceID, spanID: spanID, flags: flags & knownFlags, traceState: state, isRemote: true)
    }

    /// The value of two lowercase hexadecimal digits.
    private static func byte(_ text: Substring) -> UInt8? {
      guard text.utf8.count == 2, text.utf8.allSatisfy("0123456789abcdef".utf8.contains) else { return nil }
      return UInt8(text, radix: 16)
    }
  }

  /// The W3C `baggage` header.
  public struct BaggagePropagator: Propagator {
    public init() {}

    public var fields: [String] { ["baggage"] }

    public func inject(_ propagation: Propagation, set: (String, String) -> Void) {
      if !propagation.baggage.isEmpty, !propagation.baggage.provenance.isRetired {
        set("baggage", propagation.baggage.description)
      }
    }

    public func extract(_ get: (String) -> [String], into propagation: inout Propagation) {
      let headers = get("baggage")
      let baggage = headers.count == 1 ? Baggage(header: headers[0]) : Baggage(headers: headers)
      if !baggage.isEmpty { propagation.baggage = baggage }
    }
  }
}

/// Every propagator of a handle behind the one filter that baggage passes on its way out.
struct Propagators: Sendable {
  let propagators: [any Telemetry.Propagator]
  let allowsBaggage: @Sendable (String) -> Bool

  /// The fields of all propagators, each once.
  let fields: [String]

  init(_ propagators: [any Telemetry.Propagator], allowsBaggage: @escaping @Sendable (String) -> Bool) {
    self.propagators = propagators
    self.allowsBaggage = allowsBaggage
    var seen: Set<String> = []
    fields = propagators.flatMap(\.fields).filter { seen.insert($0).inserted }
  }

  /// What may leave the process.
  func filter(_ propagation: Telemetry.Propagation) -> Telemetry.Propagation {
    var filtered = propagation
    filtered.baggage = propagation.baggage.filter(allowsBaggage)
    // The grant of baggage that stays here says nothing about the rest.
    if filtered.baggage.isEmpty { filtered.baggage = .init() }
    return filtered
  }

  /// Writes the headers of what ``filter(_:)`` returned.
  func inject(_ propagation: Telemetry.Propagation, set: (String, String) -> Void) {
    for propagator in propagators { propagator.inject(propagation, set: set) }
  }

  func extract(_ get: (String) -> [String], into propagation: inout Telemetry.Propagation) {
    for propagator in propagators { propagator.extract(get, into: &propagation) }
  }
}
