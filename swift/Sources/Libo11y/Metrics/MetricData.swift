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
    let (left, right) = (double, other.double)
    let sum = left + right
    guard sum.isFinite else {
      return (.double(sum > 0 ? .greatestFiniteMagnitude : -.greatestFiniteMagnitude), true)
    }
    // A sum beyond the limit can still round to the largest finite number. Compare
    // the smaller addend with the room left by the larger, which is exact here.
    if sum.magnitude == .greatestFiniteMagnitude, left.sign == right.sign {
      let room = Double.greatestFiniteMagnitude - max(left.magnitude, right.magnitude)
      return (.double(sum), min(left.magnitude, right.magnitude) > room)
    }
    return (.double(sum), false)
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

/// A nonnegative delta counter total. Keep a single reading inline. When several readings
/// contribute, their sum must survive reordering, overflow and subtraction of a much larger
/// baseline. Even rounding by one bit before comparison can turn a zero change into a restart.
struct CounterTotal: Sendable {
  private var reading: Telemetry.MetricValue
  private var sum: [UInt64]?

  init(_ value: Telemetry.MetricValue) { reading = value }

  private var isInteger: Bool {
    if case .int = reading { return true }
    return false
  }

  /// Little-endian words in units of the smallest positive Double (2^-1074). A finite
  /// reading needs at most 2,098 bits, with one more word enough for Int.max readings.
  private var words: [UInt64] {
    if let sum { return sum }
    let bits: UInt64
    let shift: Int
    switch reading {
    case .int(let value):
      bits = UInt64(value)
      shift = 1074
    case .double(let value):
      let exponent = Int(value.exponentBitPattern)
      bits = value.significandBitPattern | (exponent == 0 ? 0 : 1 << 52)
      shift = max(0, exponent - 1)
    }
    let offset = shift % 64
    var result = [UInt64](repeating: 0, count: shift / 64)
    result.append(bits << offset)
    let high = bits >> (64 - offset)
    if high != 0 { result.append(high) }
    return result
  }

  mutating func add(_ other: Self) {
    if sum == nil, other.sum == nil, case .int(let a) = reading, case .int(let b) = other.reading,
      a <= Int.max - b
    {
      reading = .int(a + b)
      return
    }
    var total = words
    let right = other.words
    var carry: UInt64 = 0
    for i in 0..<max(total.count, right.count) {
      if i == total.count { total.append(0) }
      let (part, first) = total[i].addingReportingOverflow(i < right.count ? right[i] : 0)
      let (word, second) = part.addingReportingOverflow(carry)
      total[i] = word
      carry = first || second ? 1 : 0
    }
    if carry != 0 { total.append(carry) }
    sum = total
    if case .double = other.reading { reading = .double(0) }
  }

  func change(since old: Self? = nil, isAtLimit: inout Bool) -> Telemetry.MetricValue {
    // A custom MetricNumber can change representations. Convert only after subtraction
    // so a fractional baseline or an integer beyond Double's precision keeps its low bits.
    let sameKind = old == nil || old?.isInteger == isInteger
    if sameKind, sum == nil, old?.sum == nil {
      guard let old, !(reading < old.reading) else { return reading }
      return reading.subtracting(old.reading)
    }
    var difference = words
    if let old {
      let baseline = old.words
      var borrow: UInt64 = 0
      for i in 0..<max(difference.count, baseline.count) {
        if i == difference.count { difference.append(0) }
        let (part, first) = difference[i].subtractingReportingOverflow(i < baseline.count ? baseline[i] : 0)
        let (word, second) = part.subtractingReportingOverflow(borrow)
        difference[i] = word
        borrow = first || second ? 1 : 0
      }
      if borrow != 0 { difference = words }  // The counter restarted.
    }
    while difference.last == 0 { difference.removeLast() }
    guard let high = difference.popLast() else {
      if sameKind && isInteger { return .int(0) }
      return .double(0)
    }

    // Normalize to 64 leading bits. Keep a sticky low bit so conversion to Double rounds
    // ties only once, even if the last nonzero bit is thousands of places below the first.
    let shift = high.leadingZeroBitCount
    let exponent = difference.count * 64 - shift - 1074
    let next = difference.popLast() ?? 0
    var leading = (high << shift) | (next >> (64 - shift))
    if sameKind && isInteger {
      if exponent + 64 <= Int.bitWidth - 1 { return .int(Int(leading >> -exponent)) }
      isAtLimit = true
      return .int(.max)
    }
    if next << shift != 0 || difference.contains(where: { $0 != 0 }) { leading |= 1 }
    if exponent + 63 > 1023 || (exponent + 63 == 1023 && leading > UInt64.max << 11) {
      isAtLimit = true
      return .double(.greatestFiniteMagnitude)
    }
    return .double(Double(sign: .plus, exponent: exponent, significand: Double(leading)))
  }
}

/// Whether a point has everything since a fixed start, or what is new since the point before.
@nonexhaustive
public enum Temporality: Sendable, Hashable { case cumulative, delta }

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
public struct MetricData: Sendable {
  @nonexhaustive
  public enum Content: Sendable {
    case sum(isMonotonic: Bool, Temporality, [NumberPoint])
    case gauge([NumberPoint])
    case histogram(Temporality, [HistogramPoint])
  }

  public struct NumberPoint: Sendable {
    public internal(set) var attributes: [String: AttributeValue] = [:]
    /// Nanoseconds since 1970, as every time here.
    public internal(set) var start: UInt64
    public internal(set) var time: UInt64
    public internal(set) var value: Telemetry.MetricValue
    public internal(set) var exemplars: [Exemplar] = []
  }

  public struct HistogramPoint: Sendable {
    public internal(set) var attributes: [String: AttributeValue] = [:]
    public internal(set) var start: UInt64
    public internal(set) var time: UInt64
    public internal(set) var count: UInt64
    /// nil when the values can fall below zero, as OpenTelemetry asks.
    public internal(set) var sum: Double?
    public internal(set) var min: Double
    public internal(set) var max: Double
    /// The upper bounds of all buckets but the last. A bound belongs to its bucket.
    public internal(set) var bounds: [Double]
    public internal(set) var bucketCounts: [UInt64]
    public internal(set) var exemplars: [Exemplar] = []
  }

  /// A measurement that stands for the others in its point.
  public struct Exemplar: Sendable {
    public internal(set) var value: Telemetry.MetricValue
    public internal(set) var time: UInt64 = 0
    /// The span it was made in.
    public internal(set) var traceID: Telemetry.TraceID?
    public internal(set) var spanID: Telemetry.SpanID?
    /// What a view removed from the attributes of the measurement.
    public internal(set) var attributes: [String: AttributeValue] = [:]
  }

  public internal(set) var scope: String
  public internal(set) var name: String
  public internal(set) var unit: String
  public internal(set) var description: String
  public internal(set) var content: Content
}
