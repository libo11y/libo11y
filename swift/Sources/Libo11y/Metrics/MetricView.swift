extension Telemetry {
  /// Which measurements become exemplars. An exemplar names the span that a measurement was made in, so a point of a
  /// metric leads to a trace.
  @nonexhaustive
  public enum ExemplarFilter: String, Sendable {
    /// Those in a sampled span.
    case traceBased = "trace_based"
    case alwaysOn = "always_on"
    case alwaysOff = "always_off"

    func allows(_ span: SpanContext?) -> Bool {
      switch self {
      case .traceBased: span?.isSampled == true
      case .alwaysOn: true
      case .alwaysOff: false
      }
    }
  }

  /// Changes the metrics that instruments make.
  ///
  /// ```swift
  /// options.metricViews = [
  ///   .init(instrument: "http.server.*", kind: .histogram, aggregation: .histogram(buckets: [0.1, 0.5, 1])),
  ///   .init(instrument: "cache.size", aggregation: .drop),
  /// ]
  /// ```
  ///
  /// An instrument makes one metric for each view that matches it, and its usual one when none does.
  public struct MetricView: Sendable {
    /// How measurements become a metric.
    @nonexhaustive
    public enum Aggregation: Sendable, Equatable {
      /// Makes no metric.
      case drop
      /// The sum of the values of a counter, an up-down counter or a histogram.
      case sum
      /// Counts the values in buckets. The numbers are the upper bounds of all buckets but the last, in rising order.
      /// No observable instrument can have it.
      case histogram(buckets: [Double])
    }

    /// The name of the instrument, in which `*` stands for any text and `?` for one character.
    public var instrument: String
    /// The kind of the instrument, or nil for every kind.
    public var kind: InstrumentKind?
    /// Another name for the metric. It has no effect when ``instrument`` can match several names.
    public var name: String?
    /// Another description for the metric.
    public var description: String?
    /// How to aggregate, or nil for what the instrument does.
    public var aggregation: Aggregation?
    /// Whether the metric keeps an attribute with this key. Series that then have equal attributes become one. It
    /// runs for each measurement, on the thread that measures. It cannot bring back what the sensitivity policy
    /// removes.
    public var keepsAttribute: (@Sendable (_ key: String) -> Bool)?

    public init(
      instrument: String, kind: InstrumentKind? = nil, name: String? = nil, description: String? = nil,
      aggregation: Aggregation? = nil, keepsAttribute: (@Sendable (_ key: String) -> Bool)? = nil
    ) {
      self.instrument = instrument
      self.kind = kind
      self.name = name
      self.description = description
      self.aggregation = aggregation
      self.keepsAttribute = keepsAttribute
    }

    var matchesSeveral: Bool { instrument.contains { $0 == "*" || $0 == "?" } }

    /// Whether `name` is one that this view is for. As in OpenTelemetry, the case counts.
    func matches(_ name: String) -> Bool {
      let (pattern, name) = (Array(instrument.utf8), Array(name.utf8))
      var (next, position) = (0, 0)
      /// Where to go on after the last `*`, and the end of what it stands for.
      var star: (next: Int, end: Int)?
      while position < name.count {
        if next < pattern.count, pattern[next] == UInt8(ascii: "*") {
          star = (next + 1, position)
          next += 1
        } else if next < pattern.count, pattern[next] == UInt8(ascii: "?") || pattern[next] == name[position] {
          (next, position) = (next + 1, position + 1)
        } else if let last = star {
          star = (last.next, last.end + 1)
          (next, position) = (last.next, last.end + 1)
        } else {
          return false
        }
      }
      return pattern[next...].allSatisfy { $0 == UInt8(ascii: "*") }
    }
  }
}

/// One metric that an instrument makes.
struct MetricStream: Sendable {
  enum Aggregation: Sendable, Equatable {
    case sum(isMonotonic: Bool)
    case lastValue
    case histogram(bounds: [Double], hasSum: Bool)
  }

  var name: String
  var description: String
  var aggregation: Aggregation
  var keepsAttribute: (@Sendable (_ key: String) -> Bool)?

  /// OpenTelemetry's buckets, which fit milliseconds.
  static let defaultBounds: [Double] = [
    0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
  ]

  static func areValid(_ bounds: [Double]) -> Bool {
    bounds.allSatisfy(\.isFinite) && zip(bounds, bounds.dropFirst()).allSatisfy { $0 < $1 }
  }

  /// The metrics that `views` make of an instrument. `buckets` is what the instrument itself asks for.
  static func all(
    for instrument: Instrument.Definition, buckets: [Double]?, _ views: [Telemetry.MetricView],
    report: (String) -> Void
  ) -> [MetricStream] {
    let (name, kind) = (instrument.name, instrument.kind)
    if let buckets, !areValid(buckets) {
      report("the buckets of the histogram \(name) do not rise. It has the usual ones")
    }
    let usual: Aggregation =
      switch kind {
      case .counter, .observableCounter: .sum(isMonotonic: true)
      case .upDownCounter, .observableUpDownCounter: .sum(isMonotonic: false)
      case .gauge, .observableGauge: .lastValue
      case .histogram: .histogram(bounds: buckets.flatMap { areValid($0) ? $0 : nil } ?? defaultBounds, hasSum: true)
      }

    let views = views.filter { ($0.kind == nil || $0.kind == kind) && $0.matches(name) }
    if views.isEmpty { return [.init(name: name, description: instrument.description, aggregation: usual)] }
    var streams: [MetricStream] = []
    for view in views where view.aggregation != .drop {
      var stream = MetricStream(
        name: name, description: view.description ?? instrument.description, aggregation: usual,
        keepsAttribute: view.keepsAttribute)
      if let new = view.name {
        if view.matchesSeveral {
          report("a view for \(view.instrument) cannot name the metric \(new), because it can match several")
        } else if !Instrument.Definition.isValid(name: new) {
          report("no metric can have the name \(new). The instrument \(name) keeps its own")
        } else {
          stream.name = new
        }
      }
      switch view.aggregation {
      // Nothing keeps the values of a histogram above zero.
      case .sum where kind == .histogram: stream.aggregation = .sum(isMonotonic: false)
      case .sum where usual != .lastValue: break
      case .histogram(let buckets) where !kind.isObservable && areValid(buckets):
        stream.aggregation = .histogram(bounds: buckets, hasSum: kind == .histogram || kind.isMonotonic)
      case nil: break
      default: report("a view has an aggregation that does not fit \(name), which keeps its own")
      }
      if streams.contains(where: { $0.name.lowercased() == stream.name.lowercased() }) {
        report("two views make the metric \(stream.name) of one instrument. The first one counts")
      } else {
        streams.append(stream)
      }
    }
    return streams
  }
}
