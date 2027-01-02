import Foundation
import Libo11yPolicy

/// What one reader has of one metric.
struct SeriesTable: Sendable {
  /// One set of attributes and what was measured with it.
  private struct Series {
    let attributes: [String: AttributeValue]
    /// The sum or the last value.
    var value: Telemetry.MetricValue
    // The rest is for a histogram.
    var count: UInt64 = 0
    var sum = 0.0
    var min = Double.infinity
    var max = -Double.infinity
    var bucketCounts: [UInt64] = []
    var exemplars: ExemplarReservoir?
  }

  /// How many series a metric has at most, without the one for all others.
  static let limit = 2000
  static let overflow: [String: AttributeValue] = ["otel.metric.overflow": true]

  let aggregation: MetricStream.Aggregation
  /// When the first interval of what is here began.
  private(set) var start: UInt64
  private var series: [Series] = []
  /// Where the series with these attributes is. `AttributeValue` compares bytes, which Swift's `String` does not.
  private var indices: [AttributeValue: Int] = [:]
  private var latestExemplar: UInt64 = 0

  init(_ aggregation: MetricStream.Aggregation, start: UInt64) {
    self.aggregation = aggregation
    self.start = start
  }

  var isEmpty: Bool { series.isEmpty }

  /// Adds one measurement, and returns whether its sum has reached the limit of its numbers. One that does not fit
  /// goes to the series for all others.
  mutating func add(
    _ value: Telemetry.MetricValue, _ attributes: [String: AttributeValue], _ exemplar: MetricData.Exemplar? = nil
  ) -> Bool {
    let known = indices[.map(attributes)]
    // The overflow point can share its attributes with an ordinary series. That never frees a place.
    let isRest = known == nil && series.count >= Self.limit
    let (index, isNew) = known.map { ($0, false) } ?? index(of: isRest ? Self.overflow : attributes)
    var (isAtLimit, bucket) = (false, 0)
    switch aggregation {
    case .lastValue: series[index].value = value
    case .sum:
      if !isNew {
        (series[index].value, isAtLimit) = series[index].value.adding(value)
      } else {
        series[index].value = value
      }
    case .histogram(let bounds, let hasSum):
      let number = value.double
      bucket = bounds.partitioningIndex { $0 >= number }
      if isNew { series[index].bucketCounts = Array(repeating: 0, count: bounds.count + 1) }
      series[index].bucketCounts[bucket] += 1
      series[index].count += 1
      series[index].min = Swift.min(series[index].min, number)
      if hasSum, series[index].min >= 0 {
        let sum = Telemetry.MetricValue.double(series[index].sum).adding(.double(number))
        (series[index].sum, isAtLimit) = (sum.sum.double, sum.isAtLimit)
      }
      series[index].max = Swift.max(series[index].max, number)
    }
    if var exemplar {
      // Read where the measurement goes in, so it lies in the interval of its point.
      exemplar.time = Swift.max(Clock.now(), start)
      latestExemplar = Swift.max(latestExemplar, exemplar.time)
      // The point does not say what the measurement was.
      if isRest { exemplar.attributes.merge(attributes) { $1 } }
      if series[index].exemplars == nil { series[index].exemplars = makeReservoir() }
      series[index].exemplars?.offer(exemplar, bucket: bucket)
    }
    return isAtLimit
  }

  /// The series of `attributes`, which is made when there is none.
  private mutating func index(of attributes: [String: AttributeValue]) -> (Int, isNew: Bool) {
    if let index = indices[.map(attributes)] { return (index, false) }
    indices[.map(attributes)] = series.count
    series.append(Series(attributes: attributes, value: .int(0)))
    return (series.count - 1, true)
  }

  private func makeReservoir() -> ExemplarReservoir {
    if case .histogram(let bounds, _) = aggregation, !bounds.isEmpty {
      return ExemplarReservoir(size: bounds.count + 1, bucketCount: bounds.count + 1)
    }
    return ExemplarReservoir(size: Self.reservoirSize, bucketCount: nil)
  }

  /// As OpenTelemetry suggests, as many as there are processors, but a large machine needs no more than eight.
  private static let reservoirSize = Swift.min(ProcessInfo.processInfo.activeProcessorCount, 8)

  /// Begins the next interval, which has nothing before `time`.
  mutating func begin(at time: UInt64) { start = Swift.max(start, time) }

  /// Returns what is here at `time`. A table of changes then starts again.
  mutating func collect(_ temporality: Temporality, at time: UInt64) -> MetricData.Content {
    // Somebody can have set the clock back, or made the instrument after the collection read it.
    let time = Swift.max(time, start, latestExemplar)
    var exemplars: [[MetricData.Exemplar]] = []
    for index in series.indices { exemplars.append(series[index].exemplars?.collect() ?? []) }
    let content: MetricData.Content
    if case .histogram(let bounds, let hasSum) = aggregation {
      content = .histogram(
        temporality,
        zip(series, exemplars).map { series, exemplars in
          .init(
            attributes: series.attributes, start: start, time: time, count: series.count,
            sum: hasSum && series.min >= 0 ? series.sum : nil,
            min: series.min, max: series.max, bounds: bounds, bucketCounts: series.bucketCounts, exemplars: exemplars)
        })
    } else {
      let points = zip(series, exemplars).map { series, exemplars in
        MetricData.NumberPoint(
          attributes: series.attributes, start: start, time: time, value: series.value, exemplars: exemplars)
      }
      if case .sum(let isMonotonic) = aggregation {
        content = .sum(isMonotonic: isMonotonic, temporality, points)
      } else {
        content = .gauge(points)
      }
    }
    if temporality == .delta { self = SeriesTable(aggregation, start: time) }
    return content
  }
}

/// A callback reports only sums or last values. Keep its labels separate until we know which callbacks returned.
/// In particular, the overflow of a report is never an application label, even if the two look alike on the wire.
struct ObservationTable: Sendable {
  struct Entry: Sendable {
    let attributes: [String: AttributeValue]
    var value: Telemetry.MetricValue
    var order: Int
    var combined: CounterTotal?
    var total: CounterTotal { combined ?? CounterTotal(value) }

    var bytes: [UInt8] {
      var writer = ProtobufWriter()
      writer.attributes(1, attributes)
      return writer.bytes
    }
  }

  enum Limit { case skip, overflow, shared }

  private let limit: Limit
  private let isGauge: Bool
  private var indices: [AttributeValue: Int] = [:]
  private(set) var entries: [Entry] = []
  private(set) var isCut = false
  /// A skipped source can also occur in another callback. Remember only its hash and
  /// bound these markers just like the readings. Beyond that every absent key is uncertain.
  private(set) var skipped: Set<Int> = []
  private(set) var lost = false
  private var rest: Entry?
  private var order = 0
  private var ranked: [(bytes: [UInt8], index: Int)] = []

  init(_ limit: Limit, isGauge: Bool = false) {
    self.limit = limit
    self.isGauge = isGauge
  }

  var isEmpty: Bool { entries.isEmpty }

  mutating func add(_ value: Telemetry.MetricValue, _ attributes: [String: AttributeValue]) -> Bool {
    order += 1
    return insert(Entry(attributes: attributes, value: value, order: order))
  }

  private mutating func insert(_ entry: Entry) -> Bool {
    let key = AttributeValue.map(entry.attributes)
    if let index = indices[key] {
      if limit == .skip {
        var total = entries[index].total
        total.add(entry.total)
        entries[index].combined = total
        return false
      }
      if isGauge {
        entries[index] = entry
        return false
      }
      let result = entries[index].value.adding(entry.value)
      entries[index].value = result.sum
      return result.isAtLimit
    }
    if entries.count < SeriesTable.limit {
      indices[key] = entries.count
      entries.append(entry)
      return false
    }
    if limit == .skip {
      isCut = true
      if !lost {
        let hash = Instrument.hash(entry.attributes)
        if skipped.count < SeriesTable.limit { skipped.insert(hash) } else if !skipped.contains(hash) { lost = true }
      }
      return false
    }
    guard limit == .shared, let index = place(for: entry.bytes) else { return overflow(entry) }
    let displaced = entries[index]
    indices[.map(displaced.attributes)] = nil
    indices[key] = index
    entries[index] = entry
    return overflow(displaced)
  }

  /// With several callbacks, use the same ordering locally and when combining their reports. A series outside
  /// the first 2,000 in one report cannot be among the first 2,000 in their union, so no series gets split.
  /// Only a full table pays for ordering.
  private mutating func place(for bytes: [UInt8]) -> Int? {
    if ranked.isEmpty {
      ranked = entries.enumerated().map { ($0.element.bytes, $0.offset) }
      ranked.sort { $0.bytes.lexicographicallyPrecedes($1.bytes) }
    }
    let position = ranked.partitioningIndex { !$0.bytes.lexicographicallyPrecedes(bytes) }
    guard position < ranked.count else { return nil }
    let index = ranked.removeLast().index
    ranked.insert((bytes, index), at: position)
    return index
  }

  private mutating func overflow(_ entry: Entry) -> Bool {
    if let previous = rest {
      if !isGauge {
        let result = previous.value.adding(entry.value)
        rest?.value = result.sum
        return result.isAtLimit
      }
      if previous.order > entry.order { return false }
    }
    rest = Entry(attributes: SeriesTable.overflow, value: entry.value, order: entry.order)
    return false
  }

  /// Orders observations within one callback and the callbacks in registration order.
  mutating func merge(_ other: Self) -> Bool {
    var isAtLimit = false
    for var entry in other.entries {
      entry.order += order
      if insert(entry) { isAtLimit = true }
    }
    if var rest = other.rest {
      rest.order += order
      if overflow(rest) { isAtLimit = true }
    }
    order += other.order
    return isAtLimit
  }

  /// Only here can an ordinary label and the overflow have the same destination.
  func write(to table: inout SeriesTable) -> Bool {
    var isAtLimit = false
    for entry in entries {
      if table.add(entry.value, entry.attributes) { isAtLimit = true }
    }
    if let rest {
      if isGauge, let index = indices[.map(SeriesTable.overflow)], entries[index].order > rest.order {
        return isAtLimit
      }
      if table.add(rest.value, SeriesTable.overflow) { isAtLimit = true }
    }
    return isAtLimit
  }
}

extension Array {
  /// The first index whose element fulfils `condition`, which holds for all after it too.
  fileprivate func partitioningIndex(_ condition: (Element) -> Bool) -> Int {
    var (low, high) = (0, count)
    while low < high {
      let middle = (low + high) / 2
      if condition(self[middle]) { high = middle } else { low = middle + 1 }
    }
    return low
  }
}

/// A fair sample of the measurements of one series.
///
/// What it kept survives a collection, because a total has all measurements since its start. The counting begins
/// again then, so new ones take the places of old ones first.
struct ExemplarReservoir: Sendable {
  private var kept: [MetricData.Exemplar?] = []
  /// How many measurements each bucket had, or all together.
  private var offered: [Int]
  private let size: Int
  private var random: SplitMix

  /// With a `bucketCount` it keeps one measurement for each bucket, otherwise `size` in all.
  init(size: Int, bucketCount: Int?, random: SplitMix = .init(seed: .random(in: .min ... .max))) {
    self.random = random
    self.size = size
    offered = Array(repeating: 0, count: bucketCount ?? 1)
    if let bucketCount { kept = Array(repeating: nil, count: bucketCount) }
  }

  mutating func offer(_ exemplar: MetricData.Exemplar, bucket: Int) {
    if offered.count > 1 {
      offered[bucket] += 1
      if Int.random(in: 0..<offered[bucket], using: &random) == 0 { kept[bucket] = exemplar }
      return
    }
    offered[0] += 1
    let place = offered[0] <= size ? offered[0] - 1 : Int.random(in: 0..<offered[0], using: &random)
    if place < kept.count { kept[place] = exemplar } else if place < size { kept.append(exemplar) }
  }

  mutating func collect() -> [MetricData.Exemplar] {
    for index in offered.indices { offered[index] = 0 }
    return kept.compactMap { $0 }
  }
}

/// Random numbers that need no call to the system, for choosing exemplars.
struct SplitMix: RandomNumberGenerator, Sendable {
  private var state: UInt64

  init(seed: UInt64) { state = seed }

  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var mixed = state
    mixed = (mixed ^ (mixed >> 30)) &* 0xBF58_476D_1CE4_E5B9
    mixed = (mixed ^ (mixed >> 27)) &* 0x94D0_49BB_1331_11EB
    return mixed ^ (mixed >> 31)
  }
}
