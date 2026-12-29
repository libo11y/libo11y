import Libo11yPolicy

extension Telemetry {
  /// A number that an instrument takes. `Int` and `Double` are the ones.
  public protocol MetricNumber: Sendable {
    var metricValue: MetricValue { get }
  }

  /// A number as OpenTelemetry sends it.
  public enum MetricValue: Sendable, Hashable {
    case int(Int)
    case double(Double)
  }

  /// What an instrument measures.
  @nonexhaustive
  public enum InstrumentKind: Sendable, Hashable {
    case counter, upDownCounter, histogram, gauge
    case observableCounter, observableUpDownCounter, observableGauge

    var isObservable: Bool {
      switch self {
      case .observableCounter, .observableUpDownCounter, .observableGauge: true
      default: false
      }
    }

    /// Whether its values only grow, or never fall below zero.
    var isMonotonic: Bool { self == .counter || self == .observableCounter }
  }
}

extension Int: Telemetry.MetricNumber {
  public var metricValue: Telemetry.MetricValue { .int(self) }
}

extension Double: Telemetry.MetricNumber {
  public var metricValue: Telemetry.MetricValue { .double(self) }
}

extension Telemetry.MetricValue {
  var double: Double {
    switch self {
    case .int(let value): Double(value)
    case .double(let value): value
    }
  }

  var isFinite: Bool { double.isFinite }

  /// A `Double` cannot tell all integers apart.
  static func < (left: Self, right: Self) -> Bool {
    if case .int(let left) = left, case .int(let right) = right { return left < right }
    return left.double < right.double
  }

  /// The sum, which stays at the largest or the smallest number instead of going beyond, and whether it did.
  func adding(_ other: Self) -> (sum: Self, isAtLimit: Bool) {
    if case .int(let left) = self, case .int(let right) = other {
      let (sum, isAtLimit) = left.addingReportingOverflow(right)
      return (.int(isAtLimit ? (right > 0 ? .max : .min) : sum), isAtLimit)
    }
    let sum = double + other.double
    if sum.isFinite { return (.double(sum), false) }
    return (.double(sum > 0 ? .greatestFiniteMagnitude : -.greatestFiniteMagnitude), true)
  }

  /// The difference, which stays within the range of numbers too.
  func subtracting(_ other: Self) -> Self {
    if case .int(let left) = self, case .int(let right) = other {
      let (difference, isAtLimit) = left.subtractingReportingOverflow(right)
      return .int(isAtLimit ? (right < 0 ? .max : .min) : difference)
    }
    return adding(.double(-other.double)).sum
  }
}

/// A sum of nonnegative counter readings from different callbacks. Either total can exceed the
/// largest reading even when their difference fits. Keep whole multiples of that maximum apart
/// from the remainder, which is in (0, maximum] for every positive total.
struct CounterTotal {
  private var multiples = 0
  private var remainder: Telemetry.MetricValue

  init(_ value: Telemetry.MetricValue) { remainder = value }

  private var maximum: Telemetry.MetricValue {
    switch remainder {
    case .int: .int(.max)
    case .double: .double(.greatestFiniteMagnitude)
    }
  }

  mutating func add(_ other: Self) {
    multiples += other.multiples
    let (larger, smaller) = remainder < other.remainder ? (other.remainder, remainder) : (remainder, other.remainder)
    let room = maximum.subtracting(larger)
    if room < smaller {
      multiples += 1
      remainder = smaller.subtracting(room)
    } else {
      remainder = larger.adding(smaller).sum
    }
  }

  func change(since old: Self, isAtLimit: inout Bool) -> Telemetry.MetricValue {
    let difference = multiples - old.multiples
    if difference < 0 || (difference == 0 && remainder < old.remainder) {
      // A lower total starts again from zero.
      if multiples == 0 { return remainder }
    } else if difference == 0 {
      return remainder.subtracting(old.remainder)
    } else if difference == 1, !(old.remainder < remainder) {
      return maximum.subtracting(old.remainder).adding(remainder).sum
    }
    isAtLimit = true
    return maximum
  }
}

/// Whether a point has everything since a fixed start, or what is new since the point before.
package enum Temporality: Sendable, Hashable { case cumulative, delta }

/// The temporality that a collector wants, as `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` names it.
package enum TemporalityPreference: String, Sendable {
  case cumulative, delta
  case lowMemory = "lowmemory"

  package func temporality(of kind: Telemetry.InstrumentKind) -> Temporality {
    switch (self, kind) {
    case (.delta, .counter), (.delta, .histogram), (.delta, .observableCounter): .delta
    case (.lowMemory, .counter), (.lowMemory, .histogram): .delta
    default: .cumulative
    }
  }
}

/// A metric as one reader collected it, after the sensitivity policy.
package struct MetricData: Sendable {
  package enum Content: Sendable {
    case sum(isMonotonic: Bool, Temporality, [NumberPoint])
    case gauge([NumberPoint])
    case histogram(Temporality, [HistogramPoint])
  }

  package struct NumberPoint: Sendable {
    package var attributes: [String: AttributeValue] = [:]
    /// Nanoseconds since 1970, as every time here.
    package var start: UInt64
    package var time: UInt64
    package var value: Telemetry.MetricValue
    package var exemplars: [Exemplar] = []
  }

  package struct HistogramPoint: Sendable {
    package var attributes: [String: AttributeValue] = [:]
    package var start: UInt64
    package var time: UInt64
    package var count: UInt64
    /// nil when the values can fall below zero, as OpenTelemetry asks.
    package var sum: Double?
    package var min: Double
    package var max: Double
    /// The upper bounds of all buckets but the last. A bound belongs to its bucket.
    package var bounds: [Double]
    package var bucketCounts: [UInt64]
    package var exemplars: [Exemplar] = []
  }

  /// A measurement that stands for the others in its point.
  package struct Exemplar: Sendable {
    package var value: Telemetry.MetricValue
    package var time: UInt64 = 0
    /// The span it was made in.
    package var traceID: Telemetry.TraceID?
    package var spanID: Telemetry.SpanID?
    /// What a view removed from the attributes of the measurement.
    package var attributes: [String: AttributeValue] = [:]
  }

  package var scope: String
  package var name: String
  package var unit: String
  package var description: String
  package var content: Content
}
