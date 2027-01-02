import Dispatch
import Foundation
import Testing

@testable import Libo11y
@testable import Libo11yPolicy

private func make(
  _ readers: MemoryMetricReader..., views: [Telemetry.MetricView] = [], filter: Telemetry.ExemplarFilter? = nil,
  piiMode: PIIMode = .drop, variables: [String: String] = [:], processMetrics: Bool = false,
  gate: RecordingGate = .alwaysOpen(), errors: Lock<[String]> = Lock([])
) throws -> Telemetry {
  var options = Libo11y.Options(serviceName: "shop", deploymentEnvironment: .test)
  options.environment = .values(
    variables.merging(["OTEL_TRACES_EXPORTER": "none", "OTEL_LOGS_EXPORTER": "none"]) { $1 })
  options.writesLogsToConsole = false
  options.metricReaders = readers
  options.metricViews = views
  options.exemplarFilter = filter
  options.piiMode = piiMode
  options.collectsProcessMetrics = processMetrics
  options.errorHandler = { error in errors.withLock { $0.append("\(error)") } }
  return try Libo11y.make(options, gate: gate)
}

extension Telemetry {
  /// What the error handler has heard, which happens on a queue of its own.
  fileprivate func reported(_ errors: Lock<[String]>) -> [String] {
    exportErrors?.drain(by: .now() + 60)
    return errors.withLock { $0 }
  }
}

extension [MetricData] {
  fileprivate subscript(name: String) -> MetricData? { first { $0.name == name } }

  /// The values of a sum or a gauge, by the text of their attributes.
  fileprivate func values(_ name: String) -> [String: Telemetry.MetricValue] {
    .init(numbers(name).map { (text($0.attributes), $0.value) }) { first, _ in first }
  }

  fileprivate func numbers(_ name: String) -> [MetricData.NumberPoint] {
    switch self[name]?.content {
    case .sum(_, _, let points), .gauge(let points): points
    default: []
    }
  }

  fileprivate func histogram(_ name: String) -> [MetricData.HistogramPoint] {
    if case .histogram(_, let points) = self[name]?.content { points } else { [] }
  }

  fileprivate func temporality(_ name: String) -> Temporality? {
    switch self[name]?.content {
    case .sum(_, let temporality, _), .histogram(let temporality, _): temporality
    default: nil
    }
  }
}

private func text(_ attributes: [String: AttributeValue]) -> String {
  attributes.keysInByteOrder().map { key in
    switch attributes[key] {
    case .string(let value): "\(key)=\(value)"
    case .int(let value): "\(key)=\(value)"
    case .bool(let value): "\(key)=\(value)"
    default: key
    }
  }.joined(separator: ",")
}

@Suite struct MetricsTests {
  @Test func countersAddUp() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    let orders = telemetry.counter("shop.orders", unit: "{order}", description: "Orders.")
    orders.add(attributes: ["kind": "new"])
    orders.add(2, attributes: ["kind": "new"])
    orders.add(4)
    let open = telemetry.upDownCounter("shop.open", of: Double.self)
    open.add(2.5)
    open.add(-1)
    let metrics = reader.collect()
    #expect(metrics.values("shop.orders") == ["kind=new": .int(3), "": .int(4)])
    #expect(metrics.values("shop.open") == ["": .double(1.5)])
    let metric = try #require(metrics["shop.orders"])
    #expect(metric.unit == "{order}" && metric.description == "Orders." && metric.scope == OTLPRequest.scopeName)
    guard case .sum(isMonotonic: true, .cumulative, let points) = metric.content else { return #expect(Bool(false)) }
    #expect(points.allSatisfy { $0.start > 0 && $0.start <= $0.time })
    if case .sum(let isMonotonic, _, _) = metrics["shop.open"]?.content { #expect(!isMonotonic) }
    #expect(reader.collect().values("shop.orders") == ["kind=new": .int(3), "": .int(4)], "totals stay")
  }

  @Test func gaugesKeepTheLastValue() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    let depth = telemetry.gauge("queue.depth")
    depth.record(3)
    depth.record(-2)
    guard case .gauge(let points)? = reader.collect()["queue.depth"]?.content else { return #expect(Bool(false)) }
    #expect(points.map(\.value) == [.int(-2)])
  }

  @Test func histogramsCountInBuckets() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    let duration = telemetry.histogram("job.duration", unit: "s", buckets: [1, 2, 5])
    for value in [0.5, 1, 1.5, 5, 6] { duration.record(value) }
    telemetry.histogram("job.size", of: Int.self).record(7)
    let metrics = reader.collect()
    let point = try #require(metrics.histogram("job.duration").first)
    #expect(point.bounds == [1, 2, 5] && point.bucketCounts == [2, 1, 1, 1], "a bound belongs to its own bucket")
    #expect(point.count == 5 && point.sum == 14 && point.min == 0.5 && point.max == 6)
    let size = try #require(metrics.histogram("job.size").first)
    #expect(size.bounds == [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000])
    #expect(size.bucketCounts[2] == 1 && size.sum == 7)
  }

  @Test func deltaStartsAgainAfterEachCollection() throws {
    let (delta, total) = (MemoryMetricReader(.delta), MemoryMetricReader())
    let telemetry = try make(delta, total)
    let counter = telemetry.counter("c")
    let histogram = telemetry.histogram("h")
    let open = telemetry.upDownCounter("u")
    for _ in 0..<2 {
      counter.add(2)
      histogram.record(1)
      open.add(1)
    }
    let first = delta.collect()
    #expect(first.values("c") == ["": .int(4)] && first.temporality("c") == .delta)
    #expect(first.histogram("h").first?.count == 2 && first.temporality("h") == .delta)
    #expect(first.temporality("u") == .cumulative, "a level makes no sense as a change")
    counter.add(5)
    let second = delta.collect()
    #expect(second.values("c") == ["": .int(5)] && second.histogram("h").isEmpty)
    #expect(second.numbers("c").first?.start == first.numbers("c").first?.time, "the intervals have no gap")
    #expect(second.values("u") == ["": .int(2)])
    #expect(delta.collect()["c"] == nil)
    counter.add(1)
    let third = delta.collect()
    #expect(third.numbers("c").first?.start ?? 0 > second.numbers("c").first?.time ?? 0, "an empty interval counts too")
    #expect(total.collect().values("c") == ["": .int(10)], "each reader has its own state")
  }

  /// The clock can be set back, and an instrument can be made while a collection runs.
  @Test func noIntervalEndsBeforeItStarts() {
    for temporality in [Temporality.cumulative, .delta] {
      var table = SeriesTable(.lastValue, start: 10)
      _ = table.add(.int(1), [:])
      guard case .gauge(let points) = table.collect(temporality, at: 5) else { return #expect(Bool(false)) }
      #expect(points.map(\.start) == [10] && points.map(\.time) == [10])
      table.begin(at: 5)
      #expect(table.start == 10)
      table.begin(at: 11)
      #expect(table.start == 11)
    }
  }

  @Test func theTemporalityFollowsThePreference() {
    typealias Kind = Telemetry.InstrumentKind
    let kinds: [Kind] = [.counter, .observableCounter, .histogram, .upDownCounter, .observableUpDownCounter]
    func deltas(_ preference: TemporalityPreference) -> [Kind] {
      kinds.filter { preference.temporality(of: $0) == .delta }
    }
    #expect(deltas(.cumulative) == [])
    #expect(deltas(.delta) == [.counter, .observableCounter, .histogram])
    #expect(deltas(.lowMemory) == [.counter, .histogram])
  }

  @Test func aSecondInstrumentIsTheSameOne() throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    telemetry.counter("c", unit: "s").add(1)
    telemetry.counter("c", unit: "s").add(2)
    #expect(telemetry.reported(errors) == [])
    // OpenTelemetry compares names without their case, and the first spelling counts.
    telemetry.counter("C", unit: "s").add(4)
    #expect(reader.collect().values("c") == ["": .int(7)])
    let warning = "the instrument C already exists as c. It keeps its first spelling"
    #expect(telemetry.reported(errors) == [warning])
    telemetry.counter("c", unit: "By").add(1)
    #expect(reader.collect().filter { $0.name == "c" }.count == 2)
    #expect(telemetry.reported(errors) == [warning, "two instruments make the metric c. Both are sent"])
  }

  @Test func aHistogramKeepsItsFirstBuckets() throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    for buckets in [[1, 2], [1, 2], nil] as [[Double]?] { telemetry.histogram("h", buckets: buckets).record(1) }
    #expect(telemetry.reported(errors) == [])
    telemetry.histogram("h", buckets: [10]).record(1)
    let point = try #require(reader.collect().histogram("h").first)
    #expect(point.bounds == [1, 2] && point.count == 4)
    #expect(telemetry.reported(errors) == ["the histogram h exists with other buckets, which it keeps"])
  }

  @Test(arguments: ["", "1a", "a b", "é", String(repeating: "a", count: 256)])
  func aNameThatNoMetricCanHave(_ name: String) throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    telemetry.counter(name).add(1)
    #expect(reader.collect().isEmpty && telemetry.reported(errors).count == 1)
  }

  @Test func numbersThatNoSumCanTake() throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    let counter = telemetry.counter("c", of: Double.self)
    for value in [1, -1, -1, .nan, .infinity] { counter.add(value) }
    telemetry.histogram("h").record(.nan)
    let metrics = reader.collect()
    #expect(metrics.values("c") == ["": .double(1)] && metrics["h"] == nil)
    #expect(telemetry.reported(errors).count == 3, "each instrument reports each problem once")
  }

  @Test func aSumStaysAtItsLimit() throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    let (up, both) = (telemetry.counter("c"), telemetry.upDownCounter("u"))
    for _ in 0..<3 { up.add(.max) }
    both.add(.min)
    both.add(-1)
    both.add(1)
    let double = telemetry.counter("d", of: Double.self)
    for _ in 0..<2 { double.add(.greatestFiniteMagnitude) }
    let metrics = reader.collect()
    #expect(metrics.values("c") == ["": .int(.max)] && metrics.values("u") == ["": .int(.min + 1)])
    #expect(metrics.values("d") == ["": .double(.greatestFiniteMagnitude)])
    #expect(telemetry.reported(errors).count == 3)
  }

  // MARK: Attributes

  @Test func aSeriesIsWhatHasTheSameBytes() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    let counter = telemetry.counter("c")
    let (one, two) = ("\u{e9}", "e\u{301}")
    #expect(one == two)
    counter.add(attributes: ["a": .string(one)])
    counter.add(attributes: ["a": .string(two)])
    counter.add(attributes: [one: 1])
    counter.add(attributes: [two: 1])
    counter.add(attributes: ["b": 1])
    counter.add(attributes: ["b": 1.0])
    for _ in 0..<3 { counter.add(attributes: ["n": .double(.nan)]) }
    let points = reader.collect().numbers("c")
    #expect(points.count == 7)
    #expect(points.first { $0.attributes["n"] != nil }?.value == .int(3))
  }

  @Test func personalDataIsNoLabel() throws {
    let attributes: [String: AttributeValue] = ["host.ip": "a@b", "http.request.header.authorization": "x", "ok": 1]
    let key = PIIHashKey(Array(repeating: 1, count: 32))
    for (mode, want) in [
      (PIIMode.drop, ["ok"]), (.hash(key: key), ["ok"]), (.allow, ["host.ip", "ok"]),
    ] {
      let reader = MemoryMetricReader()
      let telemetry = try make(reader, filter: .alwaysOn, piiMode: mode)
      telemetry.counter("c").add(attributes: attributes)
      telemetry.counter("c").add(attributes: ["ok": 1])
      let points = reader.collect().numbers("c")
      #expect(points.first?.attributes.keysInByteOrder() == want)
      #expect(points.count == (want.count == 1 ? 1 : 2))
      #expect(points.flatMap(\.exemplars).allSatisfy { $0.attributes.isEmpty })
    }
  }

  @Test func aLabelThatNestsTooDeepIsLeftOut() throws {
    let reader = MemoryMetricReader()
    var deep = AttributeValue.int(1)
    for _ in 0..<20 { deep = .array([deep]) }
    let telemetry = try make(reader)
    telemetry.counter("c").add(attributes: ["deep": deep, "ok": 1])
    #expect(reader.collect().values("c") == ["ok=1": .int(1)])
    withExtendedLifetime(telemetry) {}
  }

  @Test(arguments: [1999, 2000, 2001, 2500])
  func aStreamHasALimit(_ count: Int) throws {
    let (reader, delta) = (MemoryMetricReader(), MemoryMetricReader(.delta))
    let telemetry = try make(reader, delta)
    let counter = telemetry.counter("c")
    for round in 0..<2 {
      for number in 0..<count { counter.add(attributes: ["n": .int(number)]) }
      for (metrics, factor) in [(reader.collect(), round + 1), (delta.collect(), 1)] {
        let values = metrics.values("c")
        #expect(values.count == min(count, 2001))
        #expect(values["n=0"] == .int(factor) && values["n=1998"] == .int(factor))
        #expect(values["otel.metric.overflow=true"] == (count > 2000 ? .int((count - 2000) * factor) : nil))
      }
    }
  }

  // MARK: Views

  @Test func aViewChangesTheMetric() throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    let telemetry = try make(
      reader,
      views: [
        .init(instrument: "http.*", kind: .histogram, aggregation: .histogram(buckets: [1])),
        .init(instrument: "orders", name: "sales", description: "All sales.") { $0 == "kind" },
        .init(instrument: "noise", aggregation: .drop),
        .init(instrument: "size", aggregation: .sum),
        .init(instrument: "two", name: "one"), .init(instrument: "two"),
      ], errors: errors)
    telemetry.histogram("http.time", buckets: [7]).record(3)
    telemetry.counter("http.count").add(1)
    let orders = telemetry.counter("orders", description: "Orders.")
    orders.add(1, attributes: ["kind": "new", "shop": 1])
    orders.add(2, attributes: ["kind": "new", "shop": 2])
    telemetry.counter("noise").add(1)
    telemetry.histogram("size").record(4)
    telemetry.counter("two").add(1)
    let metrics = reader.collect()
    #expect(metrics.histogram("http.time").first?.bounds == [1], "a view wins over the instrument")
    #expect(metrics.values("http.count") == ["": .int(1)])
    #expect(metrics.values("sales") == ["kind=new": .int(3)] && metrics["orders"] == nil)
    #expect(metrics["sales"]?.description == "All sales.")
    #expect(metrics["noise"] == nil && metrics.values("size") == ["": .double(4)])
    if case .sum(let isMonotonic, _, _) = metrics["size"]?.content { #expect(!isMonotonic) }
    #expect(metrics.values("one") == ["": .int(1)] && metrics.values("two") == ["": .int(1)])
    #expect(telemetry.reported(errors) == [])
  }

  @Test(arguments: [
    ("*", "a.b", true), ("a", "a", true), ("a", "A", false), ("a", "ab", false), ("a.*", "a.b.c", true),
    ("a?c", "abc", true), ("a?c", "ac", false), ("*.c", "a.b.c", true), ("*.c", "a.c.d", false),
    ("a*b*c", "aXbXbc", true), ("**", "a", true), ("a.b", "a-b", false), ("", "a", false),
  ])
  func theNameOfAView(_ pattern: String, _ name: String, _ matches: Bool) {
    #expect(Telemetry.MetricView(instrument: pattern).matches(name) == matches)
  }

  @Test func aViewThatCannotWorkIsReported() throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    let telemetry = try make(
      reader,
      views: [
        .init(instrument: "a*", name: "b"), .init(instrument: "h", aggregation: .histogram(buckets: [2, 1])),
        .init(instrument: "g", aggregation: .sum), .init(instrument: "o", aggregation: .histogram(buckets: [1])),
        .init(instrument: "t", name: "x"), .init(instrument: "t", name: "x", aggregation: .histogram(buckets: [])),
        .init(instrument: "n", name: "1"),
      ], errors: errors)
    telemetry.counter("a").add(1)
    telemetry.histogram("h", buckets: [3]).record(1)
    telemetry.histogram("i", buckets: [.nan]).record(1)
    telemetry.gauge("g").record(1)
    telemetry.observableCounter("o") { $0.observe(1) }
    telemetry.counter("t").add(1)
    telemetry.counter("n").add(1)
    let metrics = reader.collect()
    #expect(metrics.values("a") == ["": .int(1)], "one name cannot serve several instruments")
    #expect(metrics.histogram("h").first?.bounds == [3] && metrics.histogram("i").first?.bounds.count == 15)
    #expect(metrics.values("g") == ["": .int(1)] && metrics.values("o") == ["": .int(1)])
    #expect(metrics.values("x") == ["": .int(1)] && metrics.values("n") == ["": .int(1)])
    #expect(telemetry.reported(errors).count == 7)
  }

  // MARK: Exemplars

  @Test func anExemplarNamesTheSpan() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader, views: [.init(instrument: "h") { $0 == "kept" }])
    let histogram = telemetry.histogram("h", buckets: [1, 2])
    let context = telemetry.withSpan("s") { span in
      histogram.record(0.5, attributes: ["kept": 1, "left": 2, "host.ip": "a@b"])
      histogram.record(1.5, attributes: ["kept": 1])
      telemetry.counter("c").add(3)
      return span.context
    }
    histogram.record(9, attributes: ["kept": 1])
    let metrics = reader.collect()
    let exemplars = try #require(metrics.histogram("h").first).exemplars
    #expect(exemplars.map(\.value) == [.double(0.5), .double(1.5)], "nothing outside a span")
    #expect(exemplars.allSatisfy { $0.traceID == context?.traceID && $0.spanID == context?.spanID && $0.time > 0 })
    #expect(exemplars.map(\.attributes) == [["left": 2], [:]])
    #expect(metrics.numbers("c").first?.exemplars.map(\.value) == [.int(3)])
  }

  @Test(
    arguments: [
      (nil, nil, true, 1), (nil, nil, false, 0), (.alwaysOn, "always_off", false, 1), (.alwaysOff, nil, true, 0),
      (nil, "always_on", false, 1), (nil, " ALWAYS_OFF ", true, 0), (nil, "trace_based", true, 1),
      (nil, "sometimes", true, 1),
    ] as [(Telemetry.ExemplarFilter?, String?, Bool, Int)])
  func theFilterDecidesAboutExemplars(
    _ filter: Telemetry.ExemplarFilter?, _ variable: String?, _ isSampled: Bool, _ want: Int
  ) throws {
    let (reader, errors) = (MemoryMetricReader(), Lock<[String]>([]))
    var variables = ["OTEL_TRACES_SAMPLER": isSampled ? "always_on" : "always_off"]
    variables["OTEL_METRICS_EXEMPLAR_FILTER"] = variable
    let telemetry = try make(reader, filter: filter, variables: variables, errors: errors)
    telemetry.withSpan("s") { _ in telemetry.gauge("g").record(1) }
    #expect(reader.collect().numbers("g").flatMap(\.exemplars).count == want)
    #expect(telemetry.reported(errors).count == (variable == "sometimes" ? 1 : 0))
  }

  /// The point of all others does not say what they were.
  @Test func anExemplarOfTheRestHasEveryAttribute() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader, views: [.init(instrument: "c") { $0 != "d" }], filter: .alwaysOn)
    let counter = telemetry.counter("c")
    for number in 0..<2000 { counter.add(attributes: ["n": .int(number)]) }
    counter.add(attributes: ["n": 2000, "d": 7, "host.ip": "x"])
    let rest = reader.collect().numbers("c").first { $0.attributes["otel.metric.overflow"] != nil }
    #expect(rest?.exemplars.map(\.attributes) == [["n": 2000, "d": 7]])
  }

  /// A view can take a while, and a collection can come between.
  @Test func anExemplarLiesInTheIntervalOfItsPoint() throws {
    let reader = MemoryMetricReader(.delta)
    let collects = Lock(false)
    let telemetry = try make(
      reader,
      views: [
        .init(instrument: "c") { [weak reader] _ in
          if collects.withLock({ $0 }) { _ = reader?.collect() }
          return true
        }
      ], filter: .alwaysOn)
    let counter = telemetry.counter("c")
    counter.add(attributes: ["a": 1])
    collects.withLock { $0 = true }
    counter.add(attributes: ["a": 1])
    collects.withLock { $0 = false }
    let point = try #require(reader.collect().numbers("c").first)
    #expect(point.exemplars.count == 1)
    #expect(point.exemplars.allSatisfy { point.start <= $0.time && $0.time <= point.time })
  }

  @Test func anExemplarHasOnlyWhatItsOwnViewRemoved() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(
      reader, views: [.init(instrument: "c", name: "a") { _ in false }, .init(instrument: "c")], filter: .alwaysOn)
    telemetry.counter("c").add(attributes: ["k": 1])
    let metrics = reader.collect()
    #expect(metrics.numbers("a").flatMap(\.exemplars).map(\.attributes) == [["k": 1]])
    #expect(metrics.numbers("c").flatMap(\.exemplars).map(\.attributes) == [[:]])
  }

  @Test func aReservoirKeepsAFairSample() {
    var random = SplitMix(seed: 1)
    func reservoir(_ bucketCount: Int? = nil) -> ExemplarReservoir {
      ExemplarReservoir(size: 2, bucketCount: bucketCount, random: SplitMix(seed: random.next()))
    }
    var kept: [Int: Int] = [:]
    for _ in 0..<2000 {
      var reservoir = reservoir()
      for value in 0..<10 { reservoir.offer(.init(value: .int(value), time: 1), bucket: 0) }
      let values = reservoir.collect().map(\.value)
      #expect(values.count == 2)
      for case .int(let value) in values { kept[value, default: 0] += 1 }
    }
    // Each of the ten has 400 of the 4000 places, give or take five standard deviations.
    #expect((0..<10).allSatisfy { (300...500).contains(kept[$0] ?? 0) })

    // After a collection the first ones have a place for sure, in a total that keeps the old ones.
    for bucketCount in [nil, 2] {
      var reservoir = reservoir(bucketCount)
      for value in 0..<100 {
        for _ in 0..<5 { reservoir.offer(.init(value: .int(-1), time: 1), bucket: 0) }
        _ = reservoir.collect()
        reservoir.offer(.init(value: .int(value), time: 1), bucket: 0)
        #expect(reservoir.collect().contains { $0.value == .int(value) })
      }
    }
  }

  @Test func aCumulativeSeriesKeepsItsExemplars() throws {
    let (total, delta) = (MemoryMetricReader(), MemoryMetricReader(.delta))
    let telemetry = try make(total, delta, filter: .alwaysOn)
    let histogram = telemetry.histogram("h", buckets: [1])
    func values(_ reader: MemoryMetricReader) -> [Telemetry.MetricValue] {
      reader.collect().histogram("h").flatMap(\.exemplars).map(\.value)
    }
    histogram.record(0)
    histogram.record(5)
    #expect(values(total) == [.double(0), .double(5)] && values(delta) == [.double(0), .double(5)])
    histogram.record(6)
    #expect(values(total) == [.double(0), .double(6)], "a new one takes the place of an old one")
    #expect(values(delta) == [.double(6)])
  }

  // MARK: Observable instruments

  @Test func callbacksRunForEachCollection() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    let calls = Lock(0)
    let registration = telemetry.observableCounter("calls") { observer in
      observer.observe(
        calls.withLock {
          $0 += 1; return $0
        }, attributes: ["a": 1])
    }
    telemetry.observableUpDownCounter("level", of: Double.self) { $0.observe(-1.5) }
    telemetry.observableGauge("gauge") { observer in
      observer.observe(1)
      observer.observe(2)
    }
    for round in 1...2 {
      let metrics = reader.collect()
      #expect(metrics.values("calls") == ["a=1": .int(round)] && metrics.temporality("calls") == .cumulative)
      #expect(metrics.values("level") == ["": .double(-1.5)] && metrics.values("gauge") == ["": .int(2)])
    }
    registration.cancel()
    #expect(reader.collect()["calls"] == nil && calls.withLock { $0 } == 2)
  }

  /// Runs one collection for each element of `rounds`, which has what the callback reports.
  private func deltas(
    _ rounds: [[(Int, [String: AttributeValue])]], gate: RecordingGate = .alwaysOpen(),
    views: [Telemetry.MetricView] = [], between: (Int) -> Void = { _ in }
  ) throws -> [[String: Telemetry.MetricValue]] {
    let (reader, current) = (MemoryMetricReader(.delta), Lock<[(Int, [String: AttributeValue])]>([]))
    let telemetry = try make(reader, views: views, gate: gate)
    telemetry.observableCounter("c") { observer in
      for (value, attributes) in current.withLock({ $0 }) { observer.observe(value, attributes: attributes) }
    }
    return rounds.enumerated().map { index, round in
      between(index)
      current.withLock { $0 = round }
      return reader.collect().values("c")
    }
  }

  @Test func anObservableDeltaIsTheChange() throws {
    let found = try deltas([
      [(10, ["a": 1])], [(15, ["a": 1]), (3, ["a": 2])], [(4, ["a": 2])], [(16, ["a": 1]), (1, ["a": 2])],
    ])
    #expect(
      found == [
        ["a=1": .int(10)], ["a=1": .int(5), "a=2": .int(3)], ["a=2": .int(1)],
        // One that was away starts again, and a lower value is a restart from zero.
        ["a=1": .int(16), "a=2": .int(1)],
      ])
  }

  @Test func observedIntervalsHaveNoGap() throws {
    let (delta, total) = (MemoryMetricReader(.delta), MemoryMetricReader())
    let telemetry = try make(delta, total)
    let isQuiet = Lock(false)
    telemetry.observableCounter("c") { observer in if !isQuiet.withLock({ $0 }) { observer.observe(1) } }
    func point(_ reader: MemoryMetricReader) -> MetricData.NumberPoint? { reader.collect().numbers("c").first }
    let (first, total1) = (try #require(point(delta)), try #require(point(total)))
    let second = try #require(point(delta))
    #expect(first.start < first.time && second.start == first.time && second.value == .int(0))
    isQuiet.withLock { $0 = true }
    #expect(point(delta) == nil)
    isQuiet.withLock { $0 = false }
    #expect(try #require(point(delta)).start > second.time)
    let total2 = try #require(point(total))
    #expect(total2.start == total1.start && total2.time > total1.time)
  }

  /// The change belongs to what the callback reported, before the policy or a view merges it.
  @Test func mergedSeriesKeepTheirOwnBaselines() throws {
    let rounds: [[(Int, [String: AttributeValue])]] = [
      [(10, ["host.ip": "a"]), (20, ["host.ip": "b"])], [(11, ["host.ip": "a"]), (22, ["host.ip": "b"])],
      // One of them restarts, which the sum of both would hide.
      [(12, ["host.ip": "a"]), (5, ["host.ip": "b"])], [(13, ["host.ip": "a"])],
    ]
    let want: [[String: Telemetry.MetricValue]] = [
      ["": .int(30)], ["": .int(3)], ["": .int(6)], ["": .int(1)],
    ]
    #expect(try deltas(rounds) == want)
    let renamed = rounds.map { $0.map { ($0.0, ["x": $0.1["host.ip"] ?? 0]) } }
    #expect(try deltas(renamed, views: [.init(instrument: "c") { _ in false }]) == want)
    // Keys that Swift finds equal are still two series.
    let twins: [[(Int, [String: AttributeValue])]] = [
      [(10, ["x": "\u{e9}"]), (20, ["x": "e\u{301}"])], [(11, ["x": "\u{e9}"]), (22, ["x": "e\u{301}"])],
    ]
    #expect(try deltas(twins, views: [.init(instrument: "c") { _ in false }]) == [["": .int(30)], ["": .int(3)]])
  }

  @Test func aSourceSeriesThatIsReportedTwiceCountsTwice() throws {
    #expect(try deltas([[(1, [:]), (2, [:])], [(2, [:]), (2, [:])]]) == [["": .int(3)], ["": .int(1)]])
  }

  /// Nobody knows how much of a first value belongs to the time before consent.
  @Test func underAGrantTheFirstValueOnlyStartsASeries() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let found = try deltas(
      [[(10, [:])], [(12, [:]), (5, ["late": 1])], [(13, [:])], [(20, [:])], [(21, [:])]], gate: gate
    ) {
      if $0 == 3 {
        gate.close()
        gate.open()
      }
    }
    #expect(found == [[:], ["": .int(2)], ["": .int(1)], [:], ["": .int(1)]])
  }

  @Test func anObservableDeltaHasALimitOfSources() throws {
    let (reader, errors) = (MemoryMetricReader(.delta), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    telemetry.observableCounter("c") { observer in
      for number in 0..<2005 { observer.observe(1, attributes: ["n": .int(number)]) }
    }
    #expect(reader.collect().numbers("c").count == 2000)
    #expect(telemetry.reported(errors).count == 1)
  }

  /// The collection still waits for another callback when the grant ends.
  @Test func aFinishedReportGoesWithItsGrant() async throws {
    let (gate, reader) = (RecordingGate.closed(), MemoryMetricReader())
    gate.open()
    let telemetry = try make(reader, gate: gate)
    let (list, entered, goesOn) = (Lock<ObservationList?>(nil), Lock(false), DispatchSemaphore(value: 0))
    let instrument = try #require(
      telemetry.metrics.instrument(
        .init(scope: "", name: "g", kind: .observableGauge, unit: "", description: "", isInteger: true)))
    _ = telemetry.metrics.observe(instrument) { found in
      found.add(.int(1), ["label": "from the old grant"])
      list.withLock { $0 = found }
    }
    telemetry.observableGauge("slow") { _ in
      entered.withLock { $0 = true }
      goesOn.wait()
    }
    let isDone = Lock(false)
    Thread {
      _ = reader.collect()
      isDone.withLock { $0 = true }
    }.start()
    try await eventually { entered.withLock { $0 } && list.withLock { $0?.isFinished } == true }
    #expect(list.withLock { $0?.isEmpty } == false)
    telemetry.stopRecording()
    #expect(list.withLock { $0?.isEmpty } == true)
    goesOn.signal()
    try await eventually { isDone.withLock { $0 } }
  }

  @Test func anExpiredCollectionTakesNoReports() throws {
    let reader = MemoryMetricReader(.delta, patience: .nanoseconds(0))
    let telemetry = try make(reader)
    let calls = Lock(0)
    telemetry.observableCounter("late") { observer in
      calls.withLock { $0 += 1 }
      observer.observe(1)
    }
    #expect(reader.collect().numbers("late").isEmpty)
    #expect(calls.withLock { $0 } == 0)
  }

  @Test func aCallbackThatDoesNotReturnHoldsNothingUp() async throws {
    let (reader, errors) = (MemoryMetricReader(.delta, patience: .milliseconds(200)), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    let (release, calls) = (DispatchSemaphore(value: 0), Lock(0))
    let isStuck = Lock(false)
    telemetry.observableCounter("stuck") { observer in
      let number = calls.withLock {
        $0 += 1; return $0
      }
      if isStuck.withLock({ $0 }) { release.wait() }
      observer.observe(number * 10)
    }
    telemetry.observableGauge("quick") { $0.observe(1) }
    #expect(reader.collect().values("stuck") == ["": .int(10)])
    isStuck.withLock { $0 = true }
    for _ in 0..<2 {
      let metrics = reader.collect()
      #expect(metrics["stuck"] == nil && metrics.values("quick") == ["": .int(1)])
    }
    #expect(calls.withLock { $0 } == 2, "it is not called again before it returns")
    #expect(telemetry.reported(errors).count == 2)
    isStuck.withLock { $0 = false }
    release.signal()
    // What it reported late is lost, and changed no baseline.
    var values: [String: Telemetry.MetricValue] = [:]
    try await eventually {
      values = reader.collect().values("stuck")
      return !values.isEmpty
    }
    #expect(values == ["": .int((calls.withLock { $0 } - 1) * 10)])
  }

  @Test func aCallbackMayUseOtherInstruments() async throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    let counter = telemetry.counter("c")
    let kept = Lock<Telemetry.Observer<Int>?>(nil)
    telemetry.observableGauge("g") { observer in
      counter.add(1)
      telemetry.counter("new").add(1)
      telemetry.observableGauge("inner") { $0.observe(1) }
      observer.observe(1)
      kept.withLock { $0 = observer }
    }
    let metrics = reader.collect()
    #expect(metrics.values("c") == ["": .int(1)] && metrics.values("g") == ["": .int(1)])
    #expect(metrics.values("new") == ["": .int(1)])
    kept.withLock { $0 }?.observe(5)
    #expect(reader.collect().values("g") == ["": .int(1)], "an observer ends with its callback")
    // The callback holds the handle, and the shutdown lets go of both.
    _ = await telemetry.shutdown()
  }

  /// A callback often holds a part of the application, or the handle itself.
  @Test func aShutdownLetsTheCallbacksGo() async throws {
    weak var held: Telemetry?
    do {
      let telemetry = try make(MemoryMetricReader())
      telemetry.observableGauge("g") { _ in withExtendedLifetime(telemetry) {} }
      held = telemetry
      _ = await telemetry.shutdown()
    }
    try await eventually { held == nil }
  }

  /// A handle whose metrics go to `exporter`, when somebody flushes.
  private func exporting(
    to exporter: any TelemetryExporter<MetricData>, views: [Telemetry.MetricView] = [],
    errors: Lock<[String]> = Lock([])
  ) -> Telemetry {
    var parts = Telemetry.Parts(policy: .standard)
    parts.metrics.views = views
    parts.metricReaders = [
      PeriodicMetricReader(exporter, .delta, .seconds(600), patience: .seconds(600)) { error in
        errors.withLock { $0.append("\(error)") }
      }
    ]
    return Telemetry(parts)
  }

  /// Completes an export when the test says so.
  private final class Waiting: TelemetryExporter {
    let completions = Lock<[@Sendable (Result<Void, any Error>) -> Void]>([])
    let names = Lock<[String]>([])
    func export(_ batch: [Recorded<MetricData>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void) {
      names.withLock { $0 += batch.map(\.item.name) }
      completions.withLock { $0.append(completion) }
    }
    func complete(_ result: Result<Void, any Error> = .success(())) async throws {
      try await eventually { !completions.withLock { $0.isEmpty } }
      completions.withLock { $0.removeFirst() }(result)
    }
    func discard() {}
    func stop(by deadline: DispatchTime, latest: DispatchTime) {}
    func abandon() {}
    let problem = ""
  }

  /// An earlier export can fail while a callback still runs.
  @Test(arguments: [true, false]) func aFlushHearsOfAFailureWhileItCollects(_ shutsDown: Bool) async throws {
    struct Refused: Error {}
    let exporter = Waiting()
    let telemetry = exporting(to: exporter)
    telemetry.counter("c").add(1)
    async let early = telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { !exporter.names.withLock { $0.isEmpty } }
    let (isCalled, goesOn) = (Lock(false), DispatchSemaphore(value: 0))
    telemetry.observableGauge("g") { observer in
      isCalled.withLock { $0 = true }
      goesOn.wait()
      goesOn.signal()
      observer.observe(1)
    }
    async let report =
      shutsDown ? telemetry.shutdown(timeout: .seconds(600)) : telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { isCalled.withLock { $0 } }
    try await exporter.complete(.failure(Refused()))
    goesOn.signal()
    try await exporter.complete()
    #expect(await report.metrics.contains { $0 is Refused })
    #expect(await early.metrics.contains { $0 is Refused })
  }

  /// A collection takes the changes from the instruments before the exporter has them.
  @Test func aShutdownKnowsWhatACollectionHolds() async throws {
    let (entered, goesOn) = (Lock(false), DispatchSemaphore(value: 0))
    let (exporter, errors) = (Waiting(), Lock<[String]>([]))
    let calls = Lock(0)
    let telemetry = exporting(
      to: exporter,
      views: [
        .init(instrument: "z") { _ in
          entered.withLock { $0 = true }
          goesOn.wait()
          return true
        },
        .init(instrument: "c") { _ in
          calls.withLock { $0 += 1 }
          return true
        },
      ], errors: errors)
    let counter = telemetry.counter("c")
    // The observation must count on its own, even after its registration goes away.
    // The delta view runs on the collection queue once the callback has finished. A slow test
    // cannot lose this pause to the callback timeout.
    let registration = telemetry.observableCounter("z") { $0.observe(1, attributes: ["a": 1]) }
    async let flushed = telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { entered.withLock { $0 } }
    registration.cancel()
    #expect(await telemetry.shutdown(timeout: .zero).metrics.count == 1)
    counter.add(1, attributes: ["late": true])
    #expect(calls.withLock { $0 } == 0)
    goesOn.signal()
    #expect(await flushed.metrics.count == 1 && exporter.names.withLock { $0.isEmpty })
    #expect(errors.withLock { $0.contains("timed out: the metrics were not collected in time") })
  }

  /// The final callbacks can measure. By the time the export starts there is no collection left for a later add.
  @Test func recordingEndsWithTheFinalCollection() async throws {
    let exporter = Waiting()
    let telemetry = exporting(to: exporter)
    let counter = telemetry.counter("c")
    telemetry.observableGauge("g") { _ in counter.add(1) }
    async let end = telemetry.shutdown(timeout: .seconds(60))
    try await eventually { !exporter.names.withLock { $0.isEmpty } }
    telemetry.metrics.queue.sync {}
    counter.add(2)
    #expect(telemetry.metrics.newsCount(for: 0) == 0)
    try await exporter.complete()
    #expect(await end.isComplete)
    #expect(exporter.names.withLock { $0 } == ["c"])
  }

  /// Simulate the recording deadline passing before the timer runs, on either side of collection start.
  @Test(arguments: [false, true]) func aDelayedTimerCannotHideALostCollection(_ inView: Bool) async throws {
    let (entered, release) = (Lock(false), DispatchSemaphore(value: 0))
    let exporter = Waiting()
    let telemetry = exporting(
      to: exporter,
      views: [
        .init(instrument: "c") { _ in
          entered.withLock { $0 = true }
          _ = release.wait(timeout: .now() + 10)
          return true
        }
      ])
    defer { release.signal() }
    let flushed = Lock<Telemetry.ExportReport?>(nil)
    func flush() {
      telemetry.flush(by: .now() + 30) { result in flushed.withLock { $0 = result } }
    }
    if !inView {
      telemetry.counter("n").add(1)
      telemetry.metrics.stopRecording()
      flush()
    }
    let registration = telemetry.observableCounter("c") { $0.observe(1, attributes: ["k": 1]) }
    async let end = telemetry.shutdown(timeout: .seconds(30))
    if inView {
      try await eventually { entered.withLock { $0 } }
      registration.cancel()
      flush()
      telemetry.metrics.stopRecording()
      release.signal()
    }
    #expect(await !end.isComplete)
    try await eventually { flushed.withLock { $0 != nil } }
    #expect(flushed.withLock { $0?.isComplete } == false)
    #expect(exporter.names.withLock { $0.isEmpty })
  }

  @Test func aFlushHearsOfTheLastCallbackTimeout() async throws {
    var parts = Telemetry.Parts(policy: .standard)
    parts.metricReaders = [PeriodicMetricReader(Waiting(), .delta, .seconds(600), patience: .seconds(0)) { _ in }]
    let telemetry = Telemetry(parts)
    telemetry.observableGauge("g") { $0.observe(7) }
    let stopped = Lock<Telemetry.ExportReport?>(nil)
    let flushed = Lock<Telemetry.ExportReport?>(nil)
    // Queue both calls before the reader starts its last collection.
    telemetry.metrics.queue.sync {
      telemetry.shutdown(by: .now() + 30) { result in stopped.withLock { $0 = result } }
      telemetry.flush(by: .now() + 30) { result in flushed.withLock { $0 = result } }
    }
    try await eventually { stopped.withLock { $0 != nil } && flushed.withLock { $0 != nil } }
    let expected = Telemetry.ExportError.timedOut(reason: "the callback of the instrument g has not returned")
    let finalErrors = try #require(stopped.withLock { $0?.metrics as? [Telemetry.ExportError] })
    #expect(finalErrors.contains(expected))
    #expect(!finalErrors.contains { if case .others = $0 { true } else { false } })
    #expect(flushed.withLock { $0?.metrics as? [Telemetry.ExportError] } == finalErrors)
    #expect(await telemetry.forceFlush().isComplete)
  }

  @Test func eachReaderStopsAtItsOwnFinalSnapshot() async throws {
    let (first, second) = (Waiting(), Waiting())
    var parts = Telemetry.Parts(policy: .standard)
    parts.metricReaders = [first, second].map { PeriodicMetricReader($0, .delta, .seconds(600)) { _ in } }
    let telemetry = Telemetry(parts)
    let counter = telemetry.counter("c")
    telemetry.observableGauge("g") { _ in counter.add(1) }
    async let end = telemetry.shutdown(timeout: .seconds(30))
    try await eventually { !second.names.withLock { $0.isEmpty } }
    telemetry.metrics.queue.sync {}
    #expect(telemetry.metrics.newsCount(for: 0) == 0)
    try await first.complete()
    try await second.complete()
    #expect(await end.isComplete)
  }

  @Test func theFinalSnapshotUsesTheCurrentGrant() async throws {
    let (gate, exporter) = (RecordingGate.closed(), Waiting())
    gate.open()
    var parts = Telemetry.Parts(policy: .standard)
    parts.gate = gate
    parts.metricReaders = [PeriodicMetricReader(exporter, .delta, .seconds(600)) { _ in }]
    let telemetry = Telemetry(parts)
    let caller = telemetry.carrier.storage
    telemetry.observableGauge("old") { observer in
      // Switch grants while the callback is active. Run the independent measurement
      // in the caller's context without making the callback wait for the test task.
      telemetry.carrier.withStorage(caller) {
        telemetry.stopRecording()
        gate.open()
        telemetry.counter("fresh").add(41)
      }
      observer.observe(1)
      telemetry.counter("retired").add(3)
    }
    let end = Lock<Telemetry.ExportReport?>(nil)
    telemetry.shutdown(by: .now() + 30) { result in end.withLock { $0 = result } }
    try await eventually { end.withLock { $0 != nil } || !exporter.completions.withLock { $0.isEmpty } }
    if end.withLock({ $0 == nil }) { try await exporter.complete() }
    try await eventually { end.withLock { $0 != nil } }
    #expect(end.withLock { $0?.isComplete } == true)
    #expect(exporter.names.withLock { $0 } == ["fresh"])
  }

  /// An export that waits for its next try does not wait for the callbacks too.
  @Test func aShutdownStopsTheExporterAtOnce() async throws {
    final class Stopping: TelemetryExporter {
      let calls = Lock<[String]>([])
      func export(_ batch: [Recorded<MetricData>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void) {
        calls.withLock { $0.append("export") }
        completion(.success(()))
      }
      func discard() {}
      func stop(by deadline: DispatchTime, latest: DispatchTime) { calls.withLock { $0.append("stop") } }
      func abandon() {}
      let problem = ""
    }
    let (exporter, release) = (Stopping(), DispatchSemaphore(value: 0))
    let telemetry = exporting(to: exporter)
    telemetry.counter("c").add(1)
    telemetry.metrics.queue.async { release.wait() }
    async let report = telemetry.shutdown(timeout: .seconds(600))
    try await eventually { exporter.calls.withLock { $0 } == ["stop"] }
    release.signal()
    #expect(await report.isComplete && exporter.calls.withLock { $0 } == ["stop", "export"])
  }

  /// The flush waits for a callback longer than the shutdown has time.
  @Test func aFlushHearsOfWhatAShutdownThrowsAway() async throws {
    let (entered, goesOn, exporter) = (Lock(false), DispatchSemaphore(value: 0), Waiting())
    let telemetry = exporting(to: exporter)
    telemetry.counter("c").add(42)
    telemetry.observableGauge("g") { _ in
      entered.withLock { $0 = true }
      goesOn.wait()
    }
    async let flushed = telemetry.forceFlush(timeout: .seconds(600))
    try await eventually { entered.withLock { $0 } }
    // This flush is waiting its turn on the same collection queue.
    let queued = Lock<Telemetry.ExportReport?>(nil)
    telemetry.flush(by: .now() + 600) { report in queued.withLock { $0 = report } }
    #expect(await telemetry.shutdown(timeout: .milliseconds(100)).metrics.count == 1)
    try await eventually { telemetry.metrics.isStopped }
    goesOn.signal()
    #expect(await !flushed.isComplete && exporter.names.withLock { $0.isEmpty })
    try await eventually { queued.withLock { $0 != nil } }
    #expect(queued.withLock { $0?.metrics.count } == 1)
  }

  @Test func aFlushHearsOfWhatDoesNotFit() async throws {
    let (exporter, errors) = (Waiting(), Lock<[String]>([]))
    let telemetry = exporting(to: exporter, errors: errors)
    for number in 0..<10_001 { telemetry.counter("c\(number)").add(1) }
    async let report = telemetry.forceFlush(timeout: .seconds(600))
    // Of 512 metrics each.
    for _ in 0..<20 { try await exporter.complete() }
    #expect(await report.metrics as? [Telemetry.ExportError] == [.queueFull(count: 1)])
    try await eventually { errors.withLock { $0 } == ["1 items did not fit in the queue"] }
  }

  /// The timer that says so can come later than the collection finds out.
  @Test func aCollectionThatDidNotRunIsAFailure() async throws {
    let telemetry = exporting(to: Waiting())
    telemetry.counter("c").add(42)
    let (goesOn, timers) = (DispatchSemaphore(value: 0), DispatchSemaphore(value: 0))
    telemetry.metrics.queue.async { goesOn.wait() }
    let window = FailureWindow()
    let isDone = Lock(false)
    let reader = try #require(telemetry.metricReaders.first)
    let deadline = DispatchTime.now() + 0.1
    DispatchQueue.timers.async { timers.wait() }
    defer { timers.signal() }
    reader.flush(by: deadline, window) { isDone.withLock { $0 = true } }
    // Once the queued collection has seen its deadline, other tests need their timers back,
    // even if this task has not resumed yet.
    telemetry.metrics.queue.async { timers.signal() }
    DispatchQueue.global().asyncAfter(deadline: deadline) { goesOn.signal() }
    try await eventually { isDone.withLock { $0 } }
    #expect(window.failures.errors.count == 1)
  }

  /// Nobody waits for the collection any more, so it does not call anything.
  @Test func anExpiredFlushCollectsNothing() async throws {
    let (telemetry, calls, release) = (exporting(to: Waiting()), Lock(0), DispatchSemaphore(value: 0))
    telemetry.observableGauge("g") { _ in calls.withLock { $0 += 1 } }
    telemetry.metrics.queue.async { release.wait() }
    #expect(await telemetry.forceFlush(timeout: .milliseconds(50)).metrics.count == 1)
    release.signal()
    telemetry.metrics.queue.sync {}
    #expect(calls.withLock { $0 } == 0)
  }

  /// The export of a collection can fail before the flush that asked for it goes on.
  @Test func aFlushHearsOfAnExportThatFailsAtOnce() async throws {
    struct Refused: Error {}
    final class Refusing: TelemetryExporter {
      func export(_ batch: [Recorded<MetricData>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void) {
        completion(.failure(Refused()))
      }
      func discard() {}
      func stop(by deadline: DispatchTime, latest: DispatchTime) {}
      func abandon() {}
      let problem = ""
    }
    for round in 0..<400 {
      let telemetry = exporting(to: Refusing())
      telemetry.counter("c").add(1)
      if round % 2 == 0 {
        #expect(await telemetry.forceFlush(timeout: .seconds(60)).metrics.count == 1)
        telemetry.counter("c").add(1)
      }
      #expect(await telemetry.shutdown(timeout: .seconds(60)).metrics.count == 1)
    }
  }

  /// A new callback can lie where a cancelled one was, and has nothing to do with it.
  @Test func aNewCallbackHasNoOldBaseline() throws {
    let (gate, reader) = (RecordingGate.closed(), MemoryMetricReader(.delta))
    gate.open()
    let telemetry = try make(reader, gate: gate)
    for round in 1...50 {
      let registration = telemetry.observableCounter("c") { $0.observe(round * 100) }
      #expect(reader.collect()["c"] == nil, "a first value only starts a series")
      registration.cancel()
    }
  }

  /// A part of the application that registers its callback again goes on with the same total.
  @Test func aCallbackThatReplacesAnotherGoesOn() throws {
    let (delta, total) = (MemoryMetricReader(.delta), MemoryMetricReader())
    let telemetry = try make(delta, total)
    func values() -> [Telemetry.MetricValue?] { [delta.collect().values("c")[""], total.collect().values("c")[""]] }
    let first = telemetry.observableCounter("c") { $0.observe(1000) }
    #expect(values() == [.int(1000), .int(1000)])
    first.cancel()
    #expect(!telemetry.metrics.hasNews(for: 0) && !telemetry.metrics.hasNews(for: 1))
    let second = telemetry.observableCounter("c") { $0.observe(1001) }
    #expect(values() == [.int(1), .int(1001)])
    // After a collection without it the series has ended.
    second.cancel()
    #expect(values() == [nil, nil])
    telemetry.observableCounter("c") { $0.observe(1002) }
    #expect(values() == [.int(1002), .int(1002)])
  }

  @Test func replacementsContinueTheCombinedTotalOfASeries() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let first = [1000, 2000].map { value in telemetry.observableCounter("c") { $0.observe(value) } }
    #expect(reader.collect().values("c") == ["": .int(3000)])
    for registration in first { registration.cancel() }
    for value in [2001, 1002] { telemetry.observableCounter("c") { $0.observe(value) } }
    #expect(reader.collect().values("c") == ["": .int(3)])
    #expect(reader.collect().values("c") == ["": .int(0)])
  }

  @Test(arguments: [false, true]) func replacementTotalsAreComparedBeforeLimitingTheChange(_ together: Bool) throws {
    let (reader, errors) = (MemoryMetricReader(.delta), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    func replace(_ values: [Int]) -> Telemetry.MetricValue? {
      let groups = together ? [values] : values.map { [$0] }
      let registrations = groups.map { group in
        telemetry.observableCounter("c") { observer in for value in group { observer.observe(value) } }
      }
      defer { for registration in registrations { registration.cancel() } }
      return reader.collect().values("c")[""]
    }
    #expect(replace([.max - 1]) == .int(.max - 1))
    #expect(replace([.max, 1]) == .int(2))
    #expect(replace([.max]) == .int(.max), "the counter restarted")
    #expect(telemetry.reported(errors).isEmpty)
    #expect(replace([.max, .max, 1]) == .int(.max))
    #expect(replace([.max, .max]) == .int(.max))
    #expect(telemetry.reported(errors).count == 1)
  }

  @Test func aChangeDoesNotDependOnTheOrderOfReadings() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    func replace(_ values: [Double]) -> Telemetry.MetricValue? {
      let registrations = values.map { value in telemetry.observableCounter("c", of: Double.self) { $0.observe(value) }
      }
      defer { for registration in registrations { registration.cancel() } }
      return reader.collect().values("c")[""]
    }
    _ = replace([0.1, 0.2, 0.3])
    #expect(replace([0.3, 0.2, 0.1]) == .double(0))
    _ = replace([0x1p53])
    #expect(replace([0x1p53, 1]) == .double(1))
    #expect(replace([0x1p53]) == .double(0x1p53), "a genuine decrease restarts the counter")
    let max = Double.greatestFiniteMagnitude
    _ = replace([max, 1])
    #expect(replace([1, max.nextDown, max.ulp]) == .double(0))
  }

  @Test func aChangeCanHaveAFractionalBaseline() {
    var limited = false
    var baseline = CounterTotal(.double(0.25))
    baseline.add(CounterTotal(.double(0.25)))
    #expect(CounterTotal(.int(1)).change(since: baseline, isAtLimit: &limited) == .double(0.5))
    let large = CounterTotal(.int(9_007_199_254_740_993))
    #expect(large.change(since: CounterTotal(.double(0x1p53)), isAtLimit: &limited) == .double(1))
    #expect(!limited)
  }

  @Test func overflowIsReportedAcrossCallbacksToo() throws {
    let (reader, errors) = (MemoryMetricReader(.delta), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    let maximum = Double.greatestFiniteMagnitude
    telemetry.observableCounter("together", of: Double.self) { observer in
      observer.observe(maximum)
      observer.observe(1)
    }
    telemetry.observableCounter("apart", of: Double.self) { $0.observe(maximum) }
    telemetry.observableCounter("apart", of: Double.self) { $0.observe(1) }
    let values = reader.collect()
    for name in ["together", "apart"] {
      #expect(values.values(name)[""] == .double(maximum))
      #expect(telemetry.reported(errors).contains { $0.contains("instrument \(name) has a sum") })
    }
  }

  /// A skipped source might have contributed to a replacement total even if another callback knew the key.
  @Test(arguments: [false, true]) func aSkippedSourceCannotLeaveAPartialTotal(_ cancel: Bool) throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let first = telemetry.observableCounter("c") { $0.observe(1000) }
    let initial = Lock(true)
    let other = telemetry.observableCounter("c") { observer in
      if initial.withLock({ $0 }) {
        for n in 0..<2000 { observer.observe(5, attributes: ["n": .int(n)]) }
      }
      observer.observe(2000)
    }
    _ = reader.collect()
    initial.withLock { $0 = false }
    if cancel { other.cancel() }
    first.cancel()
    telemetry.observableCounter("c") { $0.observe(cancel ? 3001 : 1001) }
    #expect(reader.collect().values("c")[""] == nil)
    #expect(reader.collect().values("c")[""] == .int(0))
  }

  @Test func skippedSeriesDoNotHideUnrelatedChanges() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let old = telemetry.observableCounter("c") { $0.observe(1000) }
    let first = Lock(true)
    telemetry.observableCounter("c") { observer in
      if first.withLock({ $0 }) {
        for n in 0..<4000 { observer.observe(1, attributes: ["n": .int(n)]) }
        // Repeating the last skipped series takes no extra space.
        observer.observe(1, attributes: ["n": 3999])
      } else {
        observer.observe(1001)
        observer.observe(9, attributes: ["new": true])
      }
    }
    _ = reader.collect()
    old.cancel()
    first.withLock { $0 = false }
    telemetry.observableCounter("c") { observer in
      for n in 0...2000 { observer.observe(1, attributes: ["n": .int(n)]) }
    }
    let values = reader.collect().values("c")
    #expect(values[""] == .int(1))
    #expect(values["new=true"] == .int(9))
  }

  @Test func replacementTotalsWaitForAllCallbacks() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let token = try #require(telemetry.gate.token)
    let instrument = try #require(
      telemetry.metrics.instrument(
        .init(scope: "", name: "c", kind: .observableCounter, unit: "", description: "", isInteger: true)))
    func report(_ number: Int, _ value: Int) -> Instrument.Report {
      var tables = instrument.makeTables(for: 0)
      _ = tables[0].add(.int(value), [:])
      return (number, tables)
    }
    for n in [1, 2] { instrument.add(callback: n) }
    let first = instrument.observe([report(1, 1000), report(2, 2000)], isComplete: true, for: 0, token)
    #expect(first.values("c") == ["": .int(3000)])
    for n in [1, 2] { instrument.remove(callback: n) }
    for n in [3, 4] { instrument.add(callback: n) }
    let partial = instrument.observe([report(3, 1001)], isComplete: false, for: 0, token)
    #expect(partial.values("c").isEmpty)
    var cut = instrument.makeTables(for: 0)
    for n in 0..<2000 { _ = cut[0].add(.int(1), ["n": .int(n)]) }
    _ = cut[0].add(.int(2001), [:])
    let truncated = instrument.observe([report(3, 1001), (4, cut)], isComplete: true, for: 0, token)
    #expect(truncated.values("c")[""] == nil)
    #expect(truncated.numbers("c").count == 2000, "unrelated sources still count")
    let complete = instrument.observe([report(3, 1001), report(4, 2001)], isComplete: true, for: 0, token)
    #expect(complete.values("c") == ["": .int(2)])
  }

  @Test func aTruncatedReportDoesNotEndAReplacedSeries() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let old = telemetry.observableCounter("c") { $0.observe(1000, attributes: ["n": 2000]) }
    _ = reader.collect()
    old.cancel()
    let cut = Lock(true)
    telemetry.observableCounter("c") { observer in
      if cut.withLock({ $0 }) {
        for i in 0..<2000 { observer.observe(1, attributes: ["n": .int(i)]) }
      }
      observer.observe(1001, attributes: ["n": 2000])
    }
    _ = reader.collect()
    cut.withLock { $0 = false }
    #expect(reader.collect().values("c") == ["n=2000": .int(1)])
  }

  private final class Owner: Sendable {
    let end: @Sendable () -> Void
    init(_ end: @escaping @Sendable () -> Void) { self.end = end }
    deinit { end() }
  }

  @Test func aCallbackIsReleasedAfterRecordingStops() async throws {
    let reader = MemoryMetricReader()
    let views = Lock(0)
    let view = Telemetry.MetricView(instrument: "c") { _ in
      views.withLock { $0 += 1 }
      return true
    }
    let telemetry = try make(reader, views: [view])
    let c = telemetry.counter("c")
    let entered = Lock(false)
    let release = DispatchSemaphore(value: 0)
    defer { release.signal() }
    do {
      let owner = Owner {
        entered.withLock { $0 = true }
        _ = release.wait(timeout: .now() + 30)
      }
      telemetry.observableGauge("g") { _ in withExtendedLifetime(owner) {} }
    }
    async let finished = telemetry.shutdown(timeout: .seconds(30))
    try await eventually { entered.withLock { $0 } }
    #expect(await telemetry.shutdown(timeout: .milliseconds(50)).isComplete)
    c.add(12, attributes: ["n": 1])
    #expect(views.withLock { $0 } == 0)
    #expect(telemetry.metrics.newsCount(for: 0) == 0)
    #expect(reader.collect().values("c").isEmpty)
    release.signal()
    _ = await finished
  }

  @Test(arguments: [TemporalityPreference.cumulative, .delta])
  func aViewThatEndsItsGrantGetsNoMoreKeys(_ preference: TemporalityPreference) throws {
    let gate = RecordingGate.closed()
    gate.open()
    let reader = MemoryMetricReader(preference)
    let keys = Lock<[String]>([])
    let telemetry = try make(
      reader,
      views: [
        .init(instrument: "c") { key in
          keys.withLock { $0.append(key) }
          gate.close()
          return true
        }
      ], gate: gate)
    telemetry.observableCounter("c") { observer in
      observer.observe(4, attributes: ["a": 1, "another": 1])
      observer.observe(3, attributes: ["b": 1])
    }
    if preference == .delta { _ = reader.collect() }
    #expect(reader.collect().values("c").isEmpty)
    #expect(keys.withLock { $0.count } == 1)
  }

  @Test func anOverflowLabelIsStillADeltaSource() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader, views: [.init(instrument: "c") { _ in false }])
    telemetry.observableCounter("c") { observer in
      observer.observe(5, attributes: ["otel.metric.overflow": true])
      for i in 0..<2000 { observer.observe(1, attributes: ["n": .int(i)]) }
    }
    #expect(reader.collect().values("c") == ["": .int(2004)])
  }

  @Test(arguments: [true, false])
  func discardedReportsLeaveRoomForTheOthers(_ cancels: Bool) async throws {
    let reader = MemoryMetricReader(patience: .seconds(5))
    let telemetry = try make(reader)
    let registration = Lock<Telemetry.ObservableRegistration?>(nil)
    let done = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    defer { release.signal() }
    let first = telemetry.observableCounter("c") { observer in
      for i in 0..<2000 { observer.observe(1, attributes: ["n": .int(i)]) }
      if cancels { registration.withLock { $0 }?.cancel() }
      done.signal()
      if !cancels { release.wait() }
    }
    registration.withLock { $0 = first }
    telemetry.observableCounter("c") { observer in
      _ = done.wait(timeout: .now() + 20)
      observer.observe(44, attributes: ["n": 2400])
    }
    // A deliberately missed collection should not occupy a cooperative thread until the timeout.
    let metrics: [MetricData] = await withCheckedContinuation { continuation in
      Thread { continuation.resume(returning: reader.collect()) }.start()
    }
    #expect(metrics.values("c") == ["n=2400": .int(44)])
  }

  @Test func twoFullReportsDoNotSplitTheirSharedSeries() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    for direction in [1, -1] {
      telemetry.observableCounter("c") { observer in
        for n in 0...2001 {
          observer.observe(direction == 1 ? 1 : 10, attributes: ["n": .int(direction == 1 ? n : 2001 - n)])
        }
      }
    }
    let values = reader.collect().values("c")
    #expect(values.count == 2001 && values["otel.metric.overflow=true"] == .int(22))
    #expect(values.values.count { $0 == .int(11) } == 2000)
  }

  @Test func aClockChangeCannotPutAnExemplarAfterItsPoint() throws {
    var table = SeriesTable(.sum(isMonotonic: true), start: 1)
    _ = table.add(.int(4), [:], .init(value: .int(4)))
    guard case .sum(_, _, let points) = table.collect(.delta, at: 2) else {
      Issue.record("expected sum")
      return
    }
    let point = try #require(points.first)
    let example = try #require(point.exemplars.first)
    #expect(example.time <= point.time)
    #expect(table.start == point.time)
  }

  @Test func anOverflowLabelTakesOneOfTheOrdinaryPlaces() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    let counter = telemetry.counter("c")
    counter.add(100, attributes: ["otel.metric.overflow": true])
    for n in 1..<2000 { counter.add(1, attributes: ["n": .int(n)]) }
    counter.add(5, attributes: ["n": 2000])
    counter.add(7, attributes: ["n": 2001])
    let metrics = reader.collect()
    let values = metrics.values("c")
    #expect(metrics.numbers("c").count == 2000)
    #expect(values["n=2000"] == nil && values["n=2001"] == nil)
    #expect(values["otel.metric.overflow=true"] == .int(112))
  }

  @Test func aBoundedHistoryDoesNotReplayForgottenTotals() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let registrations = (0..<4).map { part in
      telemetry.observableCounter("c") { observer in
        for n in 0..<1500 { observer.observe(1000, attributes: ["n": .int(part * 1500 + n)]) }
      }
    }
    _ = reader.collect()
    for registration in registrations { registration.cancel() }
    telemetry.observableCounter("c") { observer in
      observer.observe(1001, attributes: ["n": 0])
      observer.observe(1001, attributes: ["n": 5999])
    }
    #expect(reader.collect().values("c") == ["n=0": .int(1)])
    #expect(reader.collect().values("c") == ["n=0": .int(0), "n=5999": .int(0)])
  }

  @Test func aPartialBaselineCannotBecomeAWholeOneWhenSpaceOpens() throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let fill = [0, 2000].map { start in
      telemetry.observableCounter("c") { observer in
        for n in start..<(start + 2000) { observer.observe(5, attributes: ["n": .int(n)]) }
      }
    }
    let first = telemetry.observableCounter("c") { $0.observe(1000) }
    let second = telemetry.observableCounter("c") { $0.observe(2000) }
    _ = reader.collect()
    for callback in fill { callback.cancel() }
    second.cancel()
    // The truncated collection consumes some known baselines without ending the missing series.
    let rotating = telemetry.observableCounter("c") { observer in
      for n in 0...2000 { observer.observe(6, attributes: ["n": .int(n)]) }
    }
    #expect(reader.collect().values("c")["n=0"] == .int(1))
    first.cancel()
    rotating.cancel()
    telemetry.observableCounter("c") { $0.observe(3002) }
    #expect(reader.collect().values("c").isEmpty)
    #expect(reader.collect().values("c") == ["": .int(0)])
  }

  /// The collection has already chosen its callbacks when the first one is cancelled.
  @Test func aCallbackCanBeReplacedDuringACollection() async throws {
    let reader = MemoryMetricReader(.delta)
    let telemetry = try make(reader)
    let first = telemetry.observableCounter("c") { $0.observe(1000) }
    let earlier = telemetry.observableCounter("c") {
      $0.observe(2000)
      $0.observe(1000, attributes: ["n": 1])
    }
    let (replaces, hasReplaced) = (Lock(false), Lock(false))
    telemetry.observableGauge("slow") { _ in
      guard replaces.withLock({ $0 }) else { return }
      first.cancel()
      telemetry.observableCounter("c") { $0.observe(1002) }
      hasReplaced.withLock { $0 = true }
    }
    #expect(reader.collect().values("c") == ["": .int(3000), "n=1": .int(1000)])
    earlier.cancel()
    replaces.withLock { $0 = true }
    #expect(reader.collect()["c"] == nil && hasReplaced.withLock { $0 })
    replaces.withLock { $0 = false }
    // Only the cancellation during the collection carries a baseline over it.
    telemetry.observableCounter("c") { $0.observe(1001, attributes: ["n": 1]) }
    #expect(reader.collect().values("c") == ["": .int(2), "n=1": .int(1001)])
    _ = await telemetry.shutdown()
  }

  /// Without room for every series, no change may be larger than the true one.
  @Test func changesOfTooManySourcesAreNotTotals() throws {
    let (reader, round) = (MemoryMetricReader(.delta), Lock(0))
    let telemetry = try make(reader, views: [.init(instrument: "c") { _ in false }])
    telemetry.observableCounter("c") { observer in
      let round = round.withLock { $0 }
      for number in 0..<2100 {
        observer.observe(1_000_000 + round, attributes: ["n": .int((number + 100 * round) % 2100)])
      }
    }
    _ = reader.collect()
    // The first rotation adds 100 unknown sources. From then on, the 100 returning
    // sources each contribute two increments, and the other 1,900 contribute one.
    for number in 1...3 {
      round.withLock { $0 = number }
      #expect(reader.collect().values("c")[""] == .int(number == 1 ? 1900 : 2100))
    }
  }

  /// The attribute that libo11y gives the series for all others can also come from the application.
  @Test func theAttributeOfTheRestIsAnOrdinaryOne() throws {
    let found = try deltas([[(10, ["otel.metric.overflow": true])], [(12, ["otel.metric.overflow": true])]])
    #expect(found == [["otel.metric.overflow=true": .int(10)], ["otel.metric.overflow=true": .int(2)]])
  }

  @Test func whatACallbackReportsLateIsNotKept() async throws {
    let (gate, reader) = (RecordingGate.closed(), MemoryMetricReader(patience: .milliseconds(100)))
    gate.open()
    let telemetry = try make(reader, gate: gate)
    let (entered, goesOn, list) = (Lock(0), DispatchSemaphore(value: 0), Lock<ObservationList?>(nil))
    let instrument = try #require(
      telemetry.metrics.instrument(
        .init(scope: "", name: "g", kind: .observableGauge, unit: "", description: "", isInteger: true)))
    _ = telemetry.metrics.observe(instrument) { found in
      found.add(.int(1), [:])
      list.withLock { $0 = found }
      entered.withLock { $0 += 1 }
      goesOn.wait()
      found.add(.int(2), ["host.ip": "x"])
      entered.withLock { $0 += 1 }
    }
    // The end of the wait takes it, and so does the end of the grant.
    for endsGrant in [false, true] {
      entered.withLock { $0 = 0 }
      let done = Lock(false)
      Thread {
        _ = reader.collect()
        done.withLock { $0 = true }
      }.start()
      try await eventually { entered.withLock { $0 } == 1 }
      if endsGrant { telemetry.stopRecording() }
      if !endsGrant { try await eventually { done.withLock { $0 } } }
      #expect(list.withLock { $0?.isEmpty } == true)
      goesOn.signal()
      try await eventually { entered.withLock { $0 } == 2 }
      #expect(list.withLock { $0?.isEmpty } == true)
      try await eventually { done.withLock { $0 } }
      gate.open()
    }
  }

  /// What a callback does belongs to the grant that it was called under, whatever it does it with.
  @Test func aCallbackRecordsNothingUnderAnotherGrant() async throws {
    let (gate, reader) = (RecordingGate.closed(), MemoryMetricReader())
    gate.open()
    let (spans, logs) = (MemoryProcessor<SpanData>(), MemoryProcessor<Telemetry.LogRecord>())
    var parts = Telemetry.Parts(policy: .standard)
    parts.gate = gate
    parts.metricReaders = [reader]
    parts.spanProcessors = [spans]
    parts.logs.processors = [logs]
    let telemetry = Telemetry(parts)
    let counter = telemetry.counter("c")
    let isFirst = Lock(true)
    @Sendable func use() {
      counter.add(1)
      telemetry.event("e")
      telemetry.withSpan("s") { _ in counter.add(1) }
      telemetry.withBaggage(.init()) { telemetry.startSpan("s").end() }
      telemetry.wrap { counter.add(1) }()
    }
    telemetry.observableGauge("g") { observer in
      let isFirst = isFirst.withLock { isFirst in
        defer { isFirst = false }
        return isFirst
      }
      if isFirst {
        telemetry.stopRecording()
        gate.open()
      }
      use()
      observer.observe(1)
    }
    #expect(reader.collect().isEmpty && spans.items.isEmpty && logs.items.isEmpty)
    #expect(!telemetry.metrics.hasNews(for: 0) || telemetry.metrics.newsCount(for: 0) == 0)
    #expect(reader.collect().values("c") == ["": .int(3)] && spans.items.count == 2 && logs.items.count == 1)
    // Other work goes on under the next grant.
    telemetry.stopRecording()
    gate.open()
    use()
    #expect(telemetry.metrics.newsCount(for: 0) == 1 && spans.items.count == 2 && logs.items.count == 1)
    _ = await telemetry.shutdown()
  }

  @Test func whatACallbackWrapsStaysWithItsGrant() async throws {
    let (gate, reader, kept) = (RecordingGate.closed(), MemoryMetricReader(), Lock<[@Sendable () throws -> Void]>([]))
    gate.open()
    let telemetry = try make(reader, gate: gate)
    let (counter, before) = (telemetry.counter("c"), telemetry.wrap { telemetry.counter("c").add(1) })
    let withContext = telemetry.withBaggage(.init()) { telemetry.wrap { counter.add(1) } }
    let registration = telemetry.observableGauge("g") { _ in
      telemetry.stopRecording()
      gate.open()
      let fails: @Sendable () throws -> Void = { counter.add(1) }
      kept.withLock { $0 = [telemetry.wrap { counter.add(1) }, telemetry.wrap(fails)] }
      before()
      withContext()
    }
    _ = reader.collect()
    registration.cancel()
    for body in kept.withLock({ $0 }) { try body() }
    #expect(reader.collect()["c"] == nil && telemetry.metrics.newsCount(for: 0) == 0)
    // Work that no callback started goes on under the next grant.
    before()
    #expect(reader.collect().values("c") == ["": .int(1)])
    _ = await telemetry.shutdown()
  }

  /// For changes, the views run after the callbacks.
  @Test(arguments: [TemporalityPreference.delta, .cumulative])
  func theViewOfACallbackStaysWithItsGrant(_ preference: TemporalityPreference) async throws {
    let (gate, reader) = (RecordingGate.closed(), MemoryMetricReader(preference))
    gate.open()
    let (counter, closes) = (Lock<Telemetry.Counter<Int>?>(nil), Lock(false))
    let telemetry = try make(
      reader,
      views: [
        .init(instrument: "o") { _ in
          if closes.withLock({ $0 }) {
            gate.close()
            gate.open()
            counter.withLock { $0 }?.add(21)
          }
          return true
        }
      ], gate: gate)
    counter.withLock { $0 = telemetry.counter("c") }
    let total = Lock(0)
    telemetry.observableCounter("o") { observer in
      let value = total.withLock { total in
        total += 1
        return total
      }
      observer.observe(value, attributes: ["a": 1])
    }
    _ = reader.collect()
    closes.withLock { $0 = true }
    _ = reader.collect()
    closes.withLock { $0 = false }
    #expect(reader.collect()["c"] == nil)
    counter.withLock { $0 = nil }
    _ = await telemetry.shutdown()
  }

  /// The end of what a callback holds is code of the application, which can use the handle.
  @Test func theEndOfACallbackCanUseTheHandle() async throws {
    let ended = Lock(0)
    let telemetry = try make(MemoryMetricReader())
    func observe() -> Telemetry.ObservableRegistration {
      let owner = Owner {
        telemetry.counter("ended").add(1)
        telemetry.observableGauge("g") { _ in }
        ended.withLock { $0 += 1 }
      }
      return telemetry.observableGauge("g") { _ in withExtendedLifetime(owner) {} }
    }
    // A registration that is kept keeps nothing else.
    let kept = observe()
    kept.cancel()
    #expect(ended.withLock { $0 } == 1)
    let other = observe()
    _ = await telemetry.shutdown(timeout: .seconds(60))
    #expect(ended.withLock { $0 } == 2)
    withExtendedLifetime((kept, other)) {}
  }

  /// Nobody misses what a cancelled callback did not say.
  @Test func aCallbackCanBeCancelledWhileItRuns() async throws {
    let (reader, errors) = (MemoryMetricReader(patience: .milliseconds(200)), Lock<[String]>([]))
    let telemetry = try make(reader, errors: errors)
    let (registration, release) = (Lock<Telemetry.ObservableRegistration?>(nil), DispatchSemaphore(value: 0))
    let made = telemetry.observableGauge("g") { observer in
      observer.observe(1)
      registration.withLock { $0 }?.cancel()
      release.wait()
      observer.observe(2)
    }
    registration.withLock { $0 = made }
    #expect(reader.collect()["g"] == nil && telemetry.reported(errors) == [])
    release.signal()
    #expect(reader.collect()["g"] == nil && telemetry.reported(errors) == [])
    _ = await telemetry.shutdown()
  }

  @Test func aTotalOfManySourcesIsWhole() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(
      reader, views: [.init(instrument: "c") { _ in false }, .init(instrument: "g") { _ in false }])
    telemetry.observableCounter("c") { observer in
      for number in 0..<2500 { observer.observe(1, attributes: ["n": .int(number)]) }
    }
    // The last one counts, also when its attributes came before.
    telemetry.observableGauge("g") { observer in
      for (value, name) in [(1, "a"), (2, "b"), (3, "a")] { observer.observe(value, attributes: ["n": .string(name)]) }
    }
    telemetry.observableCounter("many") { observer in
      for number in 0..<2005 { observer.observe(1, attributes: ["n": .int(number)]) }
    }
    let metrics = reader.collect()
    #expect(metrics.values("c") == ["": .int(2500)] && metrics.values("g") == ["": .int(3)])
    #expect(metrics.values("many").count == 2001 && metrics.values("many")["otel.metric.overflow=true"] == .int(5))
  }

  /// Together the callbacks have as many series as a metric can.
  @Test func callbacksShareTheirSeries() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    telemetry.observableCounter("c") { $0.observe(5, attributes: ["n": 2000]) }
    telemetry.observableCounter("c") { observer in
      for number in 0...2000 { observer.observe(1, attributes: ["n": .int(number)]) }
    }
    let values = reader.collect().values("c")
    // The encoded attributes for 2000 sort before those for 255.
    #expect(values["n=2000"] == .int(6) && values["otel.metric.overflow=true"] == .int(1))
    #expect(values.count == 2001)
  }

  @Test func theLastValueCountsAlsoInTheRest() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    telemetry.observableGauge("g") { observer in
      for number in 0..<2000 { observer.observe(0, attributes: ["n": .int(number)]) }
      for (value, number) in [(1, 2000), (2, 2001), (3, 2000)] {
        observer.observe(value, attributes: ["n": .int(number)])
      }
    }
    #expect(reader.collect().values("g")["otel.metric.overflow=true"] == .int(3))
  }

  @Test func severalCallbacksMakeOneMetric() throws {
    let (total, delta) = (MemoryMetricReader(), MemoryMetricReader(.delta))
    let telemetry = try make(total, delta)
    for value in [1, 2] {
      telemetry.observableCounter("c") { $0.observe(value) }
      telemetry.observableGauge("g") { $0.observe(value) }
    }
    for want in [3, 0] {
      #expect(total.collect().values("c") == ["": .int(3)] && total.collect().values("g") == ["": .int(2)])
      #expect(delta.collect().values("c") == ["": .int(want)])
    }
  }

  @Test func aLargeCounterThatRestartsIsNoNegativeChange() throws {
    #expect(try deltas([[(.max, [:])], [(.max - 1, [:])]]) == [["": .int(.max)], ["": .int(.max - 1)]])
  }

  /// A series that was away begins again, and its start says so.
  @Test func aSeriesThatComesBackHasANewStart() async throws {
    let (reader, shown) = (MemoryMetricReader(patience: .milliseconds(300)), Lock<Set<Int>>([1, 2]))
    let telemetry = try make(reader)
    let (isStuck, release) = (Lock(false), DispatchSemaphore(value: 0))
    telemetry.observableCounter("c") { observer in
      for number in shown.withLock({ $0 }).sorted() { observer.observe(1, attributes: ["n": .int(number)]) }
    }
    telemetry.observableCounter("c") { _ in if isStuck.withLock({ $0 }) { release.wait() } }
    func starts() -> ([UInt64?], UInt64) {
      let points = reader.collect().numbers("c")
      return (
        [1, 2].map { number in points.first { $0.attributes["n"] == .int(number) }?.start }, points.first?.time ?? 0
      )
    }
    let (first, _) = starts()
    shown.withLock { $0 = [1] }
    let (second, time) = starts()
    shown.withLock { $0 = [1, 2] }
    let (third, _) = starts()
    #expect(first[0] == first[1] && second == [first[0], nil])
    #expect(third == [first[0], time])
    // Also when all of them were away.
    shown.withLock { $0 = [] }
    _ = starts()
    shown.withLock { $0 = [1, 2] }
    let (fourth, _) = starts()
    #expect(fourth[0] == fourth[1] && fourth[0] ?? 0 > time)
    // One that only did not answer in time has not ended.
    isStuck.withLock { $0 = true }
    shown.withLock { $0 = [1] }
    _ = starts()
    shown.withLock { $0 = [1, 2] }
    #expect(starts().0 == fourth)
    release.signal()
  }

  @Test func noMeasurementIsLaterThanItsPoint() async throws {
    let reader = MemoryMetricReader()
    let counter = Lock<Telemetry.Counter<Int>?>(nil)
    // This view runs while metrics are collected.
    let telemetry = try make(
      reader,
      views: [
        .init(instrument: "g") { _ in
          counter.withLock { $0 }?.add(1)
          return true
        }
      ], filter: .alwaysOn)
    telemetry.observableGauge("g") { $0.observe(1, attributes: ["a": 1]) }
    counter.withLock { $0 = telemetry.counter("c") }
    for _ in 0..<3 {
      let point = try #require(reader.collect().numbers("c").first)
      #expect(!point.exemplars.isEmpty && point.exemplars.allSatisfy { $0.time <= point.time })
    }
    counter.withLock { $0 = nil }
    _ = await telemetry.shutdown()
  }

  @Test func nothingMeasuresAfterAShutdown() async throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    _ = await telemetry.shutdown()
    telemetry.counter("fresh").add(1)
    let calls = Lock(0)
    telemetry.observableGauge("g") { _ in calls.withLock { $0 += 1 } }
    #expect(telemetry.metrics.newsCount(for: 0) == 0 && reader.collect().isEmpty && calls.withLock { $0 } == 0)
  }

  /// Nothing would come of the call.
  @Test func aDroppedInstrumentCallsNothing() throws {
    let (reader, calls) = (MemoryMetricReader(), Lock(0))
    let telemetry = try make(reader, views: [.init(instrument: "g", aggregation: .drop)])
    telemetry.observableGauge("g") { _ in calls.withLock { $0 += 1 } }
    #expect(reader.collect()["g"] == nil && calls.withLock { $0 } == 0)
  }

  /// A sum of values below zero says nothing, and OpenTelemetry leaves it out.
  @Test func aHistogramOfALevelHasNoSum() throws {
    let reader = MemoryMetricReader()
    let errors = Lock<[String]>([])
    let views: [Telemetry.MetricView] = ["u", "g", "c", "h", "large"].map {
      .init(instrument: $0, aggregation: .histogram(buckets: [0]))
    }
    let telemetry = try make(reader, views: views, errors: errors)
    telemetry.upDownCounter("u").add(-3)
    telemetry.gauge("g").record(-3)
    telemetry.counter("c").add(3)
    telemetry.histogram("h").record(3)
    let metrics = reader.collect()
    let sums = ["u", "g", "c", "h"].map { metrics.histogram($0).first?.sum }
    #expect(sums == [nil, nil, 3, 3])
    telemetry.histogram("h").record(-1)
    let point = try #require(reader.collect().histogram("h").first)
    #expect(point.sum == nil && point.min == -1 && point.count == 2)
    #expect(metrics.histogram("u").first?.min == -3)
    let large = telemetry.gauge("large", of: Double.self)
    for _ in 0..<2 { large.record(.greatestFiniteMagnitude) }
    let signed = telemetry.histogram("signed")
    signed.record(-1)
    for _ in 0..<2 { signed.record(.greatestFiniteMagnitude) }
    let signedPoint = try #require(reader.collect().histogram("signed").first)
    #expect(signedPoint.sum == nil && signedPoint.count == 3)
    #expect(telemetry.reported(errors) == [], "no sum, no limit")
  }

  // MARK: The gate

  @Test func aGrantStartsWithNothing() throws {
    let (gate, reader) = (RecordingGate.closed(), MemoryMetricReader())
    let telemetry = try make(reader, filter: .alwaysOn, gate: gate)
    let (counter, calls) = (telemetry.counter("c"), Lock(0))
    telemetry.observableGauge("g") { observer in
      calls.withLock { $0 += 1 }
      observer.observe(1)
    }
    counter.add(1)
    #expect(reader.collect().isEmpty && calls.withLock { $0 } == 0, "nothing is collected without consent")
    gate.open()
    let before = Clock.now()
    counter.add(2)
    #expect(reader.collect().values("c") == ["": .int(2)] && reader.collect().numbers("c").first?.start ?? 0 >= before)
    telemetry.stopRecording()
    #expect(reader.collect().isEmpty)
    counter.add(4)
    let again = Clock.now()
    gate.open()
    #expect(reader.collect()["c"] == nil)
    counter.add(8)
    let point = try #require(reader.collect().numbers("c").first)
    #expect(point.value == .int(8) && point.exemplars.map(\.value) == [.int(8)] && point.start >= again)
  }

  /// The gate can close without telling the instruments, between two steps of `stopRecording`.
  @Test func aClosedGateIsEnough() throws {
    let (gate, reader) = (RecordingGate.closed(), MemoryMetricReader())
    let telemetry = try make(reader, gate: gate)
    gate.open()
    telemetry.counter("c").add(1)
    gate.close()
    gate.open()
    #expect(reader.collect()["c"] == nil)
  }

  /// A span of another handle can end before the metric does, and the exemplar would outlive it.
  @Test func anExemplarNamesNoSpanOfAnotherGrant() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let app = try make(MemoryMetricReader(), gate: gate)
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    app.withSpan("s") { _ in
      telemetry.withPropagation(app.propagation) { telemetry.counter("c").add(1) }
    }
    let point = try #require(reader.collect().numbers("c").first)
    #expect(point.value == .int(1) && point.exemplars.isEmpty)
  }

  // MARK: What libo11y measures itself

  @Test func violationsAreAMetric() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader)
    telemetry.withSpan("s", attributes: ["host.ip": "a@b"]) { _ in }
    telemetry.event("e", attributes: ["host.ip": "a@b"])
    telemetry.event("e", attributes: ["host.ip": "a@b"])
    let metrics = reader.collect()
    #expect(
      metrics.values("o11y.schema.violations") == [
        "o11y.rule=pii_attribute,o11y.signal=traces": .int(1), "o11y.rule=pii_attribute,o11y.signal=logs": .int(2),
      ])
    #expect(metrics["o11y.schema.violations"]?.unit == "{violation}")
  }

  #if !os(iOS)
    @Test func theProcessIsMeasured() throws {
      let reader = MemoryMetricReader()
      let telemetry = try make(reader, processMetrics: true)
      let files = try (0..<10).map { _ in try #require(FileHandle(forReadingAtPath: "/dev/null")) }
      let metrics = reader.collect()
      withExtendedLifetime((telemetry, files)) {}
      #expect(Set(metrics.values("process.cpu.time").keys) == ["cpu.mode=user", "cpu.mode=system"])
      func value(_ name: String) -> Int {
        if case .int(let value)? = metrics.values(name)[""] { value } else { 0 }
      }
      let memory = value("process.memory.usage")
      #expect(memory > 1 << 20 && value("process.memory.virtual") > memory)
      #expect((1..<10_000).contains(value("process.thread.count")))
      #expect((10..<100_000).contains(value("process.unix.file_descriptor.count")))
      #expect(metrics["process.cpu.time"]?.unit == "s" && metrics["process.memory.usage"]?.unit == "By")
    }
  #endif

  @Test func aHandleWithoutMetricsMeasuresNothing() throws {
    let reader = MemoryMetricReader()
    let telemetry = try make(reader, variables: ["OTEL_SDK_DISABLED": "true"])
    telemetry.counter("c").add(1)
    let calls = Lock(0)
    telemetry.observableGauge("g") { _ in calls.withLock { $0 += 1 } }
    #expect(reader.collect().isEmpty && calls.withLock { $0 } == 0)
    #expect(telemetry.effectiveConfiguration["o11y.config.metrics"] == "none")
    #expect(try make(reader).effectiveConfiguration["o11y.config.metrics"] == "injected")
    Telemetry.inert.counter("c").add(1)
  }

  /// Nothing is counted twice or lost while two readers collect.
  @Test func concurrentRecordingsAllCount() async throws {
    let (first, second) = (MemoryMetricReader(.delta), MemoryMetricReader(.delta))
    let telemetry = try make(first, second)
    let counter = telemetry.counter("c")
    let histogram = telemetry.histogram("h")
    let isDone = Lock(false)
    func total(_ reader: MemoryMetricReader) -> (Int, UInt64) {
      let metrics = reader.collect()
      let sum = metrics.numbers("c").reduce(0) { if case .int(let value) = $1.value { $0 + value } else { $0 } }
      return (sum, metrics.histogram("h").reduce(0) { $0 + $1.count })
    }
    let found = await withTaskGroup(of: (Int, UInt64).self) { group in
      for reader in [first, second] {
        group.addTask {
          var sum = (0, UInt64(0))
          while !isDone.withLock({ $0 }) {
            let next = total(reader)
            sum = (sum.0 + next.0, sum.1 + next.1)
            await Task.yield()
          }
          return sum
        }
      }
      await withTaskGroup(of: Void.self) { writers in
        for number in 0..<4 {
          writers.addTask {
            for _ in 0..<5000 {
              counter.add(attributes: ["w": .int(number)])
              histogram.record(1)
            }
          }
        }
      }
      isDone.withLock { $0 = true }
      return await group.reduce(into: []) { $0.append($1) }
    }
    var (sum, count) = (0, UInt64(0))
    for (more, moreCount) in found + [total(first), total(second)] { (sum, count) = (sum + more, count + moreCount) }
    #expect(sum == 40_000 && count == 40_000)
  }
}
