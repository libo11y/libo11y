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
      var (table, random) = (SeriesTable(.lastValue, start: 10), SplitMix(seed: 1))
      _ = table.add(.int(1), [:], nil, &random)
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
    // OpenTelemetry compares names without their case, and the first spelling counts.
    telemetry.counter("C", unit: "s").add(4)
    #expect(reader.collect().values("c") == ["": .int(7)])
    #expect(telemetry.reported(errors) == [])
    telemetry.counter("c", unit: "By").add(1)
    #expect(reader.collect().filter { $0.name == "c" }.count == 2)
    #expect(telemetry.reported(errors) == ["two instruments make the metric c. Both are sent"])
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
    var kept: [Int: Int] = [:]
    for _ in 0..<2000 {
      var reservoir = ExemplarReservoir(size: 2, bucketCount: nil)
      for value in 0..<10 { reservoir.offer(.init(value: .int(value), time: 1), bucket: 0, &random) }
      let values = reservoir.collect().map(\.value)
      #expect(values.count == 2)
      for case .int(let value) in values { kept[value, default: 0] += 1 }
    }
    // Each of the ten has 400 of the 4000 places, give or take five standard deviations.
    #expect((0..<10).allSatisfy { (300...500).contains(kept[$0] ?? 0) })

    // After a collection the first ones have a place for sure, in a total that keeps the old ones.
    for bucketCount in [nil, 2] {
      var reservoir = ExemplarReservoir(size: 2, bucketCount: bucketCount)
      for value in 0..<100 {
        for _ in 0..<5 { reservoir.offer(.init(value: .int(-1), time: 1), bucket: 0, &random) }
        _ = reservoir.collect()
        reservoir.offer(.init(value: .int(value), time: 1), bucket: 0, &random)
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
      var parts = Telemetry.Parts(policy: .standard)
      parts.metricReaders = [PeriodicMetricReader(Refusing(), .cumulative, .seconds(600)) { _ in }]
      let telemetry = Telemetry(parts)
      telemetry.counter("c").add(1)
      if round % 2 == 0 {
        #expect(await telemetry.forceFlush(timeout: .seconds(60)).metrics.count == 1)
      }
      #expect(await telemetry.shutdown(timeout: .seconds(60)).metrics.count == 1)
    }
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
