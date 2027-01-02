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

  private enum Problem: Hashable { case notFinite, negative, limit, sources }

  private struct State {
    /// The grant that everything here belongs to.
    var token: RecordingToken?
    /// By reader and then by stream. An observable instrument has none, because each collection makes its own.
    var tables: [[SeriesTable]] = []
    /// By reader, what an observable instrument remembers.
    var observed: [Observed] = []
    /// Each reader takes its final snapshot at its own cutoff.
    var counts: [(recorded: Int, delivered: Int)]
    /// The callbacks that are not cancelled.
    var callbacks: Set<Int> = []
    var reported: Set<Problem> = []

    mutating func clear() {
      (token, tables, observed) = (nil, [], [])
      for reader in counts.indices { counts[reader].delivered = counts[reader].recorded }
    }
  }

  let definition: Definition
  let streams: [MetricStream]
  private let temporalities: [Temporality]
  private let policy: SensitivityPolicy
  private let filter: Telemetry.ExemplarFilter
  private let report: @Sendable (any Error) -> Void
  private let state: Lock<State>
  private let recording: MetricRecording

  var isStopped: Bool { recording.hasEnded }

  /// `temporalities` has the one that each reader wants.
  init(
    _ definition: Definition, _ streams: [MetricStream], _ temporalities: [Temporality], _ policy: SensitivityPolicy,
    _ filter: Telemetry.ExemplarFilter, _ token: RecordingToken?, recording: MetricRecording,
    report: @escaping @Sendable (any Error) -> Void
  ) {
    self.definition = definition
    self.streams = streams
    self.temporalities = temporalities
    self.policy = policy
    self.filter = filter
    self.recording = recording
    self.report = report
    state = Lock(State(counts: temporalities.map { _ in (0, 0) }))
    // Totals count from here.
    if let token { state.withLock { _ = accept(token, &$0) } }
  }

  /// What one stream keeps of a measurement.
  private struct Part {
    var attributes: [String: AttributeValue]
    var exemplar: MetricData.Exemplar?
  }

  /// Applies the policy and the views, which are code of the application, so no lock is held.
  private func split(
    _ attributes: [String: AttributeValue], _ token: RecordingToken, _ exemplar: MetricData.Exemplar? = nil
  ) -> [Part]? {
    var attributes = attributes
    policy.applyToMetric(&attributes)
    var parts: [Part] = []
    for stream in streams {
      var part = Part(attributes: attributes, exemplar: exemplar)
      if let keeps = stream.keepsAttribute {
        // A filter can end the grant or shut down the handle itself.
        for (key, value) in attributes {
          guard !token.isRetired, !isStopped else { return nil }
          if !keeps(key) {
            part.attributes[key] = nil
            part.exemplar?.attributes[key] = value
          }
        }
      }
      parts.append(part)
    }
    return parts
  }

  /// Whether work with `token` may go in. What an earlier grant left is forgotten then.
  private func accept(_ token: RecordingToken, _ state: inout State) -> Bool {
    if token.isRetired || isStopped { return false }
    let token = token.handleToken
    if state.token !== token {
      let now = Clock.now()
      state.clear()
      state.token = token
      if definition.kind.isObservable {
        state.observed = temporalities.map { _ in Observed(last: now, starts: streams.map { _ in [:] }) }
      } else {
        state.tables = temporalities.map { _ in streams.map { SeriesTable($0.aggregation, start: now) } }
      }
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
      case .sources: "reports more than \(SeriesTable.limit) series, and the changes of the others are not known"
      }
    report(MetricProblem(description: "the instrument \(definition.name) \(text)"))
  }

  func record(
    _ value: Telemetry.MetricValue, _ attributes: [String: AttributeValue], _ span: Telemetry.SpanContext?,
    _ token: RecordingToken
  ) {
    guard !streams.isEmpty, !temporalities.isEmpty, !isStopped, !token.isRetired, isUsable(value) else { return }
    // An exemplar cannot outlive the grant of its span, which another handle may end.
    let span = span.flatMap { $0.provenance.joined(to: token) === token ? $0 : nil }
    var exemplar: MetricData.Exemplar?
    if filter.allows(span) {
      exemplar = .init(value: value, traceID: span?.traceID, spanID: span?.spanID)
    }
    guard let parts = split(attributes, token, exemplar) else { return }
    let isAtLimit = state.withLock { state in
      guard accept(token, &state) else { return false }
      var isAtLimit = false
      for reader in state.tables.indices {
        if state.tables.count > 1, recording.isFinished(reader) { continue }
        state.counts[reader].recorded += 1
        for (stream, part) in parts.enumerated() {
          let result = state.tables[reader][stream].add(value, part.attributes, part.exemplar)
          isAtLimit = isAtLimit || result
        }
      }
      return isAtLimit
    }
    if isAtLimit { tell(.limit) }
  }

  /// Whether something was measured that the exporter of `reader` does not have.
  func hasNews(for reader: Int) -> Bool {
    state.withLock { state in
      state.token?.isRetired == false && state.counts[reader].recorded > state.counts[reader].delivered
    }
  }

  /// The exporter of `reader` has the first `count` measurements.
  func deliver(_ count: Int, to reader: Int) {
    state.withLock { $0.counts[reader].delivered = max($0.counts[reader].delivered, count) }
  }

  /// Forgets everything whose grant has ended.
  func discard() { state.withLock { if $0.token?.isRetired == true { $0.clear() } } }

  /// Forgets everything once the pipeline has stopped.
  func stop() { state.withLock { $0.clear() } }

  /// Returns what `reader` has not collected yet, or the totals, and how many measurements that covers.
  func collect(for reader: Int, _ token: RecordingToken) -> (metrics: [MetricData], count: Int) {
    let temporality = temporalities[reader]
    return state.withLock { state in
      // The last collection closes recording before reading the synchronous tables.
      guard !token.isRetired, state.token === token.handleToken || accept(token, &state) else { return ([], 0) }
      // Read under the lock, so nothing in it is later.
      let time = Clock.now()
      let metrics = streams.indices.compactMap { stream -> MetricData? in
        if state.tables[reader][stream].isEmpty {
          if temporality == .delta { state.tables[reader][stream].begin(at: time) }
          return nil
        }
        return data(streams[stream], state.tables[reader][stream].collect(temporality, at: time))
      }
      return (metrics, state.counts[reader].recorded)
    }
  }

  private func data(_ stream: MetricStream, _ content: MetricData.Content) -> MetricData {
    MetricData(
      scope: definition.scope, name: stream.name, unit: definition.unit, description: stream.description,
      content: content)
  }
}

/// Something that an instrument cannot do.
struct MetricProblem: Error, CustomStringConvertible {
  let description: String
}

// MARK: Observable instruments

extension Instrument {
  /// What one reader remembers between two collections of an observable instrument.
  private struct Observed {
    /// When the last collection was, or when the instrument was made.
    var last: UInt64
    /// By callback.
    var baselines: [Int: Baselines] = [:]
    /// Those of cancelled callbacks. A new one that reports such a series goes on with it, until a collection has gone
    /// by without it.
    var left = Baselines()
    /// The current collection cannot replace a callback cancelled after it chose its callbacks.
    var late: Baselines?
    /// By stream, when each series of a total began. One that was away begins again.
    var starts: [[AttributeValue: UInt64]]

    mutating func cancel(_ baselines: Baselines) {
      if late != nil { late?.add(baselines, sharing: left.values) } else { left.add(baselines) }
    }

    mutating func endCollection(complete: Bool) {
      if complete { left = late ?? Baselines() } else if let late { left.add(late) }
      late = nil
    }
  }

  /// A skipped contribution makes a combined baseline unknown, in either cancellation order.
  private enum Baseline {
    case known(CounterTotal), unknown

    mutating func add(_ other: Self) {
      guard case .known(var total) = self, case .known(let part) = other else {
        self = .unknown
        return
      }
      total.add(part)
      self = .known(total)
    }
  }

  /// The last report of one callback or the combined totals of cancelled callbacks.
  private struct Baselines {
    /// By the hash of the attributes. They can be personal data, which nothing here keeps.
    var values: [Int: Baseline] = [:]
    /// Whether it reported more series than there was room for.
    var isCut = false
    /// Whether the reader actually forgot a previously known value.
    var lost = false

    mutating func keepMissing(from before: Baselines, skipped: Set<Int>, waiting: Baselines) {
      lost = lost || before.lost
      for (key, value) in before.values where values[key] == nil {
        guard values.count < 2 * SeriesTable.limit else {
          lost = true
          break
        }
        values[key] = value
      }
      // A replacement already waiting for a complete report keeps its original baseline.
      for key in skipped where values[key] == nil && waiting.values[key] == nil {
        guard values.count < 2 * SeriesTable.limit else { lost = true; break }
        values[key] = .unknown
      }
    }

    /// After losing a key, a newly admitted total could be partial even when space opens up again.
    mutating func add(_ other: Self, sharing earlier: [Int: Baseline] = [:]) {
      if other.lost { values = values.filter { other.values[$0.key] != nil } }
      // Cancellations before and during a collection share one budget of distinct keys.
      var room = 2 * SeriesTable.limit - values.count - earlier.keys.count { values[$0] == nil }
      let canAdmit = !lost
      for (key, total) in other.values {
        if values[key] != nil {
          values[key]?.add(total)
        } else if canAdmit, earlier[key] != nil || room > 0 {
          if earlier[key] == nil { room -= 1 }
          values[key] = total
        } else {
          lost = true
        }
      }
      lost = lost || other.lost
      isCut = isCut || other.isCut || lost
    }
  }

  /// What a callback reported, by its number.
  typealias Report = (callback: Int, tables: [ObservationTable])

  func add(callback: Int) { state.withLock { _ = $0.callbacks.insert(callback) } }

  func remove(callback: Int) {
    state.withLock { state in
      state.callbacks.remove(callback)
      for reader in state.observed.indices {
        guard let baselines = state.observed[reader].baselines.removeValue(forKey: callback) else { continue }
        // Under a grant nobody knows whether a new callback counts the same thing.
        if state.token?.canRetire == false {
          state.observed[reader].cancel(baselines)
        }
      }
    }
  }

  /// `reader` begins to collect. ``observe(_:isComplete:for:_:)`` ends that.
  func beginCollection(for reader: Int) {
    guard reportsChanges(to: reader) else { return }
    state.withLock { if !$0.observed.isEmpty { $0.observed[reader].late = Baselines() } }
  }

  /// Whether `reader` gets changes. They are those of each series that a callback reported, before the policy or a
  /// view merges some of them.
  func reportsChanges(to reader: Int) -> Bool { temporalities[reader] == .delta }

  /// Tables for what a callback reports to `reader`: one for each stream, or a single one for each series as it was
  /// reported.
  func makeTables(for reader: Int, shared: Bool = false) -> [ObservationTable] {
    if reportsChanges(to: reader) { return [ObservationTable(.skip)] }
    return streams.map { ObservationTable(shared ? .shared : .overflow, isGauge: $0.aggregation == .lastValue) }
  }

  /// Returns what to add to each report table, or nil for a value that does not count.
  func parts(
    of value: Telemetry.MetricValue, _ attributes: [String: AttributeValue], for reader: Int, _ token: RecordingToken
  ) -> [[String: AttributeValue]]? {
    guard !isStopped, isUsable(value) else { return nil }
    return reportsChanges(to: reader) ? [attributes] : split(attributes, token)?.map(\.attributes)
  }

  /// Tells that a sum in a report has reached its limit.
  func reachedLimit() { tell(.limit) }

  private typealias Measurement = (attributes: [String: AttributeValue], value: Telemetry.MetricValue)

  /// Returns the totals, the levels or the changes for `reader`. `reports` are those of the callbacks that have
  /// returned, and `isComplete` says whether all have.
  func observe(
    _ reports: [Report], isComplete: Bool, for reader: Int, _ token: RecordingToken
  ) -> [MetricData] {
    let time = Clock.now()
    let isDelta = reportsChanges(to: reader)
    var isAtLimit = false
    let taken = state.withLock { state -> (last: UInt64, reports: [Report], changes: [Measurement])? in
      guard accept(token, &state) else { return nil }
      let active = reports.filter { state.callbacks.contains($0.callback) }
      let last = state.observed[reader].last
      state.observed[reader].last = max(last, time)
      let changes = isDelta ? self.changes(active, isComplete, token, &state.observed[reader], &isAtLimit) : []
      return (last, active, changes)
    }
    guard let taken else { return [] }

    // Nothing else has these tables, so no lock is needed while the code of the application runs.
    var tables = streams.map { SeriesTable($0.aggregation, start: taken.last) }
    for change in taken.changes {
      guard !token.isRetired, !isStopped, let parts = split(change.attributes, token) else { return [] }
      for (stream, part) in parts.enumerated() {
        let result = tables[stream].add(change.value, part.attributes)
        isAtLimit = isAtLimit || result
      }
    }
    if !isDelta, let first = taken.reports.first {
      for stream in tables.indices {
        var total = first.tables[stream]
        for report in taken.reports.dropFirst() {
          if total.merge(report.tables[stream]) { isAtLimit = true }
        }
        if total.write(to: &tables[stream]) { isAtLimit = true }
      }
    }
    guard !token.isRetired, !isStopped else { return [] }
    if isAtLimit { tell(.limit) }
    if isDelta, taken.reports.contains(where: { $0.tables[0].isCut }) { tell(.sources) }

    var contents = tables.indices.map { stream in
      tables[stream].isEmpty ? nil : tables[stream].collect(isDelta ? .delta : .cumulative, at: time)
    }
    if !isDelta {
      state.withLock { state in
        guard state.token === token.handleToken else { return }
        for stream in contents.indices {
          contents[stream]?.begin(
            at: &state.observed[reader].starts[stream], or: taken.last, forgetsOthers: isComplete)
          if contents[stream] == nil, isComplete { state.observed[reader].starts[stream] = [:] }
        }
      }
    }
    return zip(streams, contents).compactMap { stream, content in content.map { data(stream, $0) } }
  }

  private func changes(
    _ reports: [Report], _ isComplete: Bool, _ token: RecordingToken, _ observed: inout Observed,
    _ isAtLimit: inout Bool
  ) -> [Measurement] {
    // Decide for the whole replacement before advancing any contributor. A forgotten
    // source might be returning under its own registration, even after a deferred comparison.
    let truncated = reports.filter { $0.tables[0].isCut }
    var comparable = isComplete ? Set(observed.left.values.keys) : []
    for report in reports where !observed.left.values.isEmpty {
      let table = report.tables[0]
      let before = observed.baselines[report.callback]
      guard table.isCut || before?.isCut == true else { continue }
      let keys = table.entries.map { Self.hash($0.attributes) }
      // A report with all skipped hashes accounted for can delay only those series.
      if table.lost { comparable.formIntersection(keys) } else { comparable.subtract(table.skipped) }
      guard let before else { continue }
      for key in keys where observed.left.values[key] != nil {
        switch before.values[key] {
        case .known: continue
        case .unknown: observed.left.values[key] = .unknown
        case nil: if before.lost { observed.left.values[key] = .unknown }
        }
      }
    }
    var changes: [Measurement] = []
    var replacements: [Int: (index: Int, total: CounterTotal)] = [:]
    for report in reports {
      let before = observed.baselines[report.callback] ?? Baselines()
      let table = report.tables[0]
      var now = Baselines(isCut: table.isCut, lost: table.lost)
      for source in table.entries {
        let key = Self.hash(source.attributes)
        let total = source.total
        if case .known(let baseline) = before.values[key] {
          changes.append((source.attributes, total.change(since: baseline, isAtLimit: &isAtLimit)))
        } else if case .known = observed.left.values[key] {
          // Missing or truncated reports can withhold part of the replacement total.
          guard comparable.contains(key) else { continue }
          if replacements[key] != nil {
            replacements[key]?.total.add(total)
          } else {
            replacements[key] = (changes.count, total)
            changes.append((source.attributes, source.value))
          }
        } else if !token.canRetire, !before.lost, !observed.left.lost,
          before.values[key] == nil, observed.left.values[key] == nil
        {
          changes.append((source.attributes, total.change(isAtLimit: &isAtLimit)))
        }
        now.values[key] = .known(total)
      }
      if now.isCut { now.keepMissing(from: before, skipped: table.skipped, waiting: observed.left) }
      observed.baselines[report.callback] = now
    }
    for (key, replacement) in replacements {
      if case .known(let baseline) = observed.left.values.removeValue(forKey: key) {
        changes[replacement.index].value = replacement.total.change(since: baseline, isAtLimit: &isAtLimit)
      }
    }
    observed.endCollection(complete: isComplete && truncated.isEmpty)
    return changes
  }

  /// A hash of the bytes of the attributes, whose key only this process knows. That two of 2,000 series have the same
  /// one is as likely as 1 in 10 million million.
  static func hash(_ attributes: [String: AttributeValue]) -> Int {
    var writer = ProtobufWriter()
    writer.attributes(1, attributes)
    var hasher = Hasher()
    writer.bytes.withUnsafeBytes { hasher.combine(bytes: $0) }
    return hasher.finalize()
  }
}

extension MetricData.Content {
  /// Gives the points of a total the starts of their series. A new one begins at `time`, when the collection before it
  /// was.
  fileprivate mutating func begin(
    at starts: inout [AttributeValue: UInt64], or time: UInt64, forgetsOthers: Bool
  ) {
    guard case .sum(let isMonotonic, let temporality, var points) = self else { return }
    let before = starts
    // With a callback that never returns, nothing else would bound it.
    if forgetsOthers || before.count > 2 * SeriesTable.limit { starts = [:] }
    for index in points.indices {
      let key = AttributeValue.map(points[index].attributes)
      points[index].start = before[key] ?? time
      starts[key] = points[index].start
    }
    self = .sum(isMonotonic: isMonotonic, temporality, points)
  }
}
