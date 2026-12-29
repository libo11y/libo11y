import Libo11yPolicy

/// The state of an instrument for every reader.
final class Instrument: Sendable {
  struct Definition: Sendable, Hashable {
    let scope: String
    let name: String
    let kind: Telemetry.InstrumentKind
    let unit: String
    let description: String
    /// Whether its numbers are integers.
    let isInteger: Bool

    /// Whether OpenTelemetry allows the name.
    static func isValid(name: String) -> Bool {
      guard let first = name.utf8.first, name.utf8.count <= 255, isAlphanumeric(first), first > UInt8(ascii: "9") else {
        return false
      }
      return name.utf8.allSatisfy { isAlphanumeric($0) || "_.-/".utf8.contains($0) }
    }
  }

  /// A value that a callback reported.
  struct Observation: Sendable {
    let value: Telemetry.MetricValue
    let attributes: [String: AttributeValue]
  }

  /// What a callback reported until it returned.
  struct Report {
    let callback: ObjectIdentifier
    let observations: [Observation]
  }

  private enum Problem: Hashable { case notFinite, negative, limit, sources }

  private struct State {
    /// The grant that everything here belongs to.
    var token: RecordingToken?
    /// By reader and then by stream. Those of an observable instrument only have the start of the interval.
    var tables: [[SeriesTable]] = []
    /// By reader and callback, the last value of each series that the callback reported, by the hash of its
    /// attributes. They can be personal data, which nothing here keeps.
    var baselines: [[ObjectIdentifier: [Int: Telemetry.MetricValue]]] = []
    /// By reader, whether something was measured since the last collection.
    var hasNews: [Bool] = []
    var reported: Set<Problem> = []
    var random = SplitMix(seed: .random(in: .min ... .max))
    var isStopped = false

    mutating func clear() { (token, tables, baselines, hasNews) = (nil, [], [], []) }
  }

  let definition: Definition
  let streams: [MetricStream]
  private let temporalities: [Temporality]
  private let policy: SensitivityPolicy
  private let filter: Telemetry.ExemplarFilter
  private let report: @Sendable (any Error) -> Void
  private let state = Lock(State())

  /// `temporalities` has the one that each reader wants.
  init(
    _ definition: Definition, _ streams: [MetricStream], _ temporalities: [Temporality], _ policy: SensitivityPolicy,
    _ filter: Telemetry.ExemplarFilter, _ token: RecordingToken?, report: @escaping @Sendable (any Error) -> Void
  ) {
    self.definition = definition
    self.streams = streams
    self.temporalities = temporalities
    self.policy = policy
    self.filter = filter
    self.report = report
    // Totals count from here.
    if let token { state.withLock { _ = accept(token, &$0) } }
  }

  /// What one stream keeps of a measurement.
  private struct Part {
    let attributes: [String: AttributeValue]
    let exemplar: MetricData.Exemplar?
  }

  /// Applies the policy and the views, which are code of the application, so no lock is held.
  private func split(
    _ value: Telemetry.MetricValue, _ attributes: [String: AttributeValue], _ span: Telemetry.SpanContext?
  ) -> [Part] {
    var attributes = attributes
    policy.applyToMetric(&attributes)
    var exemplar: MetricData.Exemplar?
    if filter.allows(span) {
      exemplar = .init(value: value, time: Clock.now(), traceID: span?.traceID, spanID: span?.spanID)
    }
    return streams.map { stream in
      guard let keeps = stream.keepsAttribute else { return Part(attributes: attributes, exemplar: exemplar) }
      let kept = attributes.filter { keeps($0.key) }
      if kept.count < attributes.count { exemplar?.attributes = attributes.filter { kept[$0.key] == nil } }
      defer { exemplar?.attributes = [:] }
      return Part(attributes: kept, exemplar: exemplar)
    }
  }

  /// Whether work with `token` may go in. What an earlier grant left is forgotten then.
  private func accept(_ token: RecordingToken, _ state: inout State) -> Bool {
    if token.isRetired || state.isStopped { return false }
    let token = token.handleToken
    if state.token !== token {
      let now = Clock.now()
      state.token = token
      state.tables = temporalities.map { _ in streams.map { SeriesTable($0.aggregation, start: now) } }
      state.baselines = temporalities.map { _ in [:] }
      state.hasNews = temporalities.map { _ in false }
    }
    return true
  }

  /// Whether a sum or a histogram can take the value.
  private func isUsable(_ value: Telemetry.MetricValue) -> Bool {
    if !value.isFinite {
      tell(.notFinite)
      return false
    }
    if definition.kind.isMonotonic, value.double < 0 {
      tell(.negative)
      return false
    }
    return true
  }

  /// Reports each kind of problem once, because it can come back with every measurement.
  private func tell(_ problem: Problem) {
    guard state.withLock({ $0.reported.insert(problem).inserted }) else { return }
    let text =
      switch problem {
      case .notFinite: "got a value that is no finite number, which does not count"
      case .negative: "is a counter and got a negative value, which does not count"
      case .limit: "has a sum that is too large for its numbers. It stays at the largest one"
      case .sources: "reports more than \(SeriesTable.limit) series. The others do not count"
      }
    report(MetricProblem(description: "the instrument \(definition.name) \(text)"))
  }

  func record(
    _ value: Telemetry.MetricValue, _ attributes: [String: AttributeValue], _ span: Telemetry.SpanContext?,
    _ token: RecordingToken
  ) {
    guard !streams.isEmpty, !temporalities.isEmpty, isUsable(value) else { return }
    // An exemplar cannot outlive the grant of its span, which another handle may end.
    let span = span.flatMap { $0.provenance.joined(to: token) === token ? $0 : nil }
    let parts = split(value, attributes, span)
    let isAtLimit = state.withLock { state in
      guard accept(token, &state) else { return false }
      var isAtLimit = false
      for reader in state.tables.indices {
        state.hasNews[reader] = true
        for (stream, part) in parts.enumerated() {
          let result = state.tables[reader][stream].add(value, part.attributes, part.exemplar, &state.random)
          isAtLimit = isAtLimit || result
        }
      }
      return isAtLimit
    }
    if isAtLimit { tell(.limit) }
  }

  /// What `reader` has not collected yet.
  func hasNews(for reader: Int) -> Bool {
    state.withLock { state in state.token?.isRetired == false && state.hasNews[reader] }
  }

  /// Forgets everything whose grant has ended.
  func discard() { state.withLock { if $0.token?.isRetired == true { $0.clear() } } }

  /// Forgets everything, and measures nothing any more.
  func stop() {
    state.withLock { state in
      state.isStopped = true
      state.clear()
    }
  }

  /// Returns what `reader` has not collected yet, or the totals. `reports` are those of the callbacks of an observable
  /// instrument that have returned.
  func collect(_ reports: [Report], for reader: Int, _ token: RecordingToken, at time: UInt64) -> [MetricData] {
    let temporality = temporalities[reader]
    if definition.kind.isObservable { return observe(reports, for: reader, token, at: time) }
    return state.withLock { state in
      guard accept(token, &state) else { return [] }
      state.hasNews[reader] = false
      return streams.indices.compactMap { stream in
        if state.tables[reader][stream].isEmpty {
          if temporality == .delta { state.tables[reader][stream].begin(at: time) }
          return nil
        }
        return data(streams[stream], state.tables[reader][stream].collect(temporality, at: time))
      }
    }
  }

  private func data(_ stream: MetricStream, _ content: MetricData.Content) -> MetricData {
    MetricData(
      scope: definition.scope, name: stream.name, unit: definition.unit, description: stream.description,
      content: content)
  }
}

// MARK: Observable instruments

extension Instrument {
  /// A series as a callback reported it.
  private struct Source {
    let attributes: [String: AttributeValue]
    var value: Telemetry.MetricValue
  }

  private func observe(
    _ reports: [Report], for reader: Int, _ token: RecordingToken, at time: UInt64
  ) -> [MetricData] {
    let reported = reports.map { (callback: $0.callback, sources: sources($0.observations)) }
    let isDelta = temporalities[reader] == .delta
    let (found, start): ([Source], UInt64) = state.withLock { state in
      guard accept(token, &state) else { return ([], 0) }
      let start = state.tables[reader].first?.start ?? time
      guard isDelta else { return (reported.flatMap(\.sources), start) }
      for stream in state.tables[reader].indices { state.tables[reader][stream].begin(at: time) }
      let changes = reported.flatMap { callback, sources in
        // A series that the callback did not report loses its baseline. A callback that has not returned keeps its own.
        let baselines = state.baselines[reader].updateValue([:], forKey: callback) ?? [:]
        return sources.compactMap { source -> Source? in
          let key = Self.hash(source.attributes)
          state.baselines[reader][callback]?[key] = source.value
          guard let baseline = baselines[key] else {
            // Under a grant nobody knows how much of the first value is from the time before it.
            return token.canRetire ? nil : source
          }
          // A counter that is lower than before has started again.
          let hasRestarted = definition.kind.isMonotonic && source.value.double < baseline.double
          return hasRestarted
            ? source : Source(attributes: source.attributes, value: source.value.subtracting(baseline))
        }
      }
      return (changes, start)
    }
    // Nothing else has these tables, so no lock is needed while the code of the application runs.
    var (tables, random) = (streams.map { SeriesTable($0.aggregation, start: start) }, SplitMix(seed: time))
    var isAtLimit = false
    for source in found {
      for (stream, part) in split(source.value, source.attributes, nil).enumerated() {
        let result = tables[stream].add(source.value, part.attributes, part.exemplar, &random)
        isAtLimit = isAtLimit || result
      }
    }
    if isAtLimit { tell(.limit) }
    return streams.indices.compactMap { stream in
      tables[stream].isEmpty
        ? nil : data(streams[stream], tables[stream].collect(isDelta ? .delta : .cumulative, at: time))
    }
  }

  /// The series that a callback reported. Of one that it reported twice, counters add the values, and a gauge has the
  /// last one.
  private func sources(_ observations: [Observation]) -> [Source] {
    var (sources, indices): ([Source], [AttributeValue: Int]) = ([], [:])
    var (isAtLimit, hasTooMany) = (false, false)
    for observation in observations where isUsable(observation.value) {
      if let index = indices[.map(observation.attributes)] {
        if definition.kind == .observableGauge {
          sources[index].value = observation.value
        } else {
          let result = sources[index].value.adding(observation.value)
          sources[index].value = result.sum
          isAtLimit = isAtLimit || result.isAtLimit
        }
      } else if sources.count < SeriesTable.limit {
        indices[.map(observation.attributes)] = sources.count
        sources.append(Source(attributes: observation.attributes, value: observation.value))
      } else {
        hasTooMany = true
      }
    }
    if isAtLimit { tell(.limit) }
    if hasTooMany { tell(.sources) }
    return sources
  }

  /// A hash of the bytes of the attributes, whose key only this process knows. That two of 2,000 series have the same
  /// one is as likely as 1 in 10 million million.
  private static func hash(_ attributes: [String: AttributeValue]) -> Int {
    var writer = ProtobufWriter()
    writer.attributes(1, attributes)
    var hasher = Hasher()
    writer.bytes.withUnsafeBytes { hasher.combine(bytes: $0) }
    return hasher.finalize()
  }
}

/// Something that an instrument cannot do.
struct MetricProblem: Error, CustomStringConvertible {
  let description: String
}
