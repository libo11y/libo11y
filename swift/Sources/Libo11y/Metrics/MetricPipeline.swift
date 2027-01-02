import Dispatch
import Libo11yPolicy

/// Instruments share the first shutdown caller's deadline, even if the timer queue is delayed.
struct MetricRecording: Sendable {
  private let end = Lock<DispatchTime?>(nil)
  private let finished = Lock<Set<Int>>([])

  var hasEnded: Bool { end.withLock { $0.map { $0 <= .now() } ?? false } }

  func finish(_ reader: Int) { finished.withLock { _ = $0.insert(reader) } }
  func isFinished(_ reader: Int) -> Bool { finished.withLock { $0.contains(reader) } }

  func stop(by deadline: DispatchTime) {
    end.withLock { $0 = min($0 ?? .distantFuture, deadline) }
  }
}

/// The instruments of a handle, and what collects from them.
package final class MetricPipeline: Sendable {
  struct Settings {
    var views: [Telemetry.MetricView] = []
    var filter = Telemetry.ExemplarFilter.traceBased
    /// The one that each reader wants.
    var temporalities: [TemporalityPreference] = []
  }

  private struct State {
    var instruments: [Instrument] = []
    var indices: [Instrument.Definition: Int] = [:]
    /// What a histogram asked for, by its index.
    var buckets: [Int: [Double]] = [:]
    /// The scopes and the names of all metrics in lower case, which is how OpenTelemetry compares names.
    var names: Set<[String]> = []
    var callbacks: [ObservableCallback] = []
    /// How many of the first callbacks are of libo11y itself.
    var ownCallbackCount = 0
    /// By reader, the grant of an application report taken but not handed to the exporter yet.
    var pendingObservations: [Int: RecordingToken] = [:]
    /// The readers that still have a final collection to make.
    var exporters: Set<Int> = []
    /// After a successful final collection, a later flush need not run these callbacks again.
    var collected: Set<Int> = []
    /// The number of the last callback.
    var lastCallback = 0
  }

  private let settings: Settings
  private let policy: SensitivityPolicy
  private let gate: RecordingGate
  private let bind: ObservableCallback.Binder
  let report: @Sendable (any Error) -> Void
  private let state = Lock(State())
  private let recording = MetricRecording()
  /// Collections run here, one after another. While one waits for a callback it holds up a thread, but no caller.
  let queue = DispatchQueue(label: "ing.o11y.libo11y.metrics", qos: .utility)

  init(
    _ settings: Settings, _ policy: SensitivityPolicy, _ gate: RecordingGate, bind: @escaping ObservableCallback.Binder,
    report: @escaping @Sendable (any Error) -> Void
  ) {
    self.settings = settings
    self.policy = policy
    self.gate = gate
    self.bind = bind
    self.report = report
  }

  /// The instrument that `definition` describes, which is an existing one when it is the same but for the case of its
  /// name. Returns nil for a name that no metric can have, which is reported, and after a shutdown.
  func instrument(_ definition: Instrument.Definition, buckets: [Double]? = nil) -> Instrument? {
    guard Instrument.Definition.isValid(name: definition.name) else {
      report(
        MetricProblem(description: "no instrument can have the name \(definition.name.prefix(80)). It measures nothing")
      )
      return nil
    }
    var problems: [String] = []
    let instrument = state.withLock { state -> Instrument? in
      if isStopped { return nil }
      let key = definition.withLowercaseName
      if let index = state.indices[key] {
        let name = state.instruments[index].definition.name
        if name != definition.name {
          problems.append("the instrument \(definition.name) already exists as \(name). It keeps its first spelling")
        }
        if let buckets, buckets != state.buckets[index] ?? MetricStream.defaultBounds {
          problems.append("the histogram \(definition.name) exists with other buckets, which it keeps")
        }
        return state.instruments[index]
      }
      let streams = MetricStream.all(for: definition, buckets: buckets, settings.views) { problems.append($0) }
      for stream in streams where !state.names.insert([definition.scope, stream.name.lowercased()]).inserted {
        problems.append("two instruments make the metric \(stream.name). Both are sent")
      }
      let instrument = Instrument(
        definition, streams, settings.temporalities.map { $0.temporality(of: definition.kind) }, policy,
        settings.filter, gate.token, recording: recording, report: report)
      state.indices[key] = state.instruments.count
      state.buckets[state.instruments.count] = buckets
      state.instruments.append(instrument)
      return instrument
    }
    for problem in problems { report(MetricProblem(description: problem)) }
    return instrument
  }

  /// Has `body` called at each collection. Returns the number of the callback, or nil when nothing needs it.
  func observe(_ instrument: Instrument, _ body: @escaping @Sendable (ObservationList) -> Void) -> Int? {
    if settings.temporalities.isEmpty || instrument.streams.isEmpty { return nil }
    return state.withLock { state in
      if isStopped { return nil }
      state.lastCallback += 1
      state.callbacks.append(ObservableCallback(state.lastCallback, instrument, bind, body))
      instrument.add(callback: state.lastCallback)
      return state.lastCallback
    }
  }

  /// Every callback until now is one of libo11y itself.
  func finishOwnCallbacks() { state.withLock { $0.ownCallbackCount = $0.callbacks.count } }

  func remove(callback number: Int) {
    // What a callback holds goes after the lock, because its end can be code of the application.
    let removed = state.withLock { state in
      state.callbacks.firstIndex { $0.number == number }.map { state.callbacks.remove(at: $0) }
    }
    removed?.cancel()
  }

  /// What a reader gets from one collection.
  struct Collection {
    var metrics: [Recorded<MetricData>] = []
    var problems: [Telemetry.ExportError] = []
    var interrupted = false
    /// How many measurements of each instrument it has.
    fileprivate var counts: [(instrument: Instrument, count: Int)] = []
  }

  /// Calls the callbacks, waits for them until `limit`, and returns what `reader` has not collected yet, or the
  /// totals. Call it on `queue`, and ``deliver(_:to:)`` once somebody else is responsible for the metrics.
  func collect(for reader: Int, until limit: DispatchTime, isFinal: Bool = false) -> Collection {
    var collection = Collection()
    guard !isStopped, !recording.isFinished(reader) else { return Collection(interrupted: true) }
    let initial = gate.token
    if let initial { observe(for: reader, until: limit, initial, &collection) }
    // A view can run past shutdown even if the callback itself finished on time.
    guard !isStopped, !recording.isFinished(reader) else { return Collection(interrupted: true) }
    if isFinal { finishRecording(for: reader) }
    // The grant can change while callbacks run. Only synchronous measurements made under
    // the current grant belong in the final snapshot. Reports keep their original token.
    if let token = isFinal ? gate.token : initial {
      let synchronous = state.withLock { $0.instruments }
      for instrument in synchronous where !instrument.definition.kind.isObservable {
        let (metrics, count) = instrument.collect(for: reader, token)
        collection.metrics += metrics.map { Recorded(item: $0, token: token) }
        collection.counts.append((instrument, count))
      }
    }
    for problem in collection.problems { report(problem) }
    return collection
  }

  private func observe(
    for reader: Int, until limit: DispatchTime, _ token: RecordingToken, _ collection: inout Collection
  ) {
    let group = DispatchGroup()
    let callbacks = state.withLock { state in
      for instrument in state.instruments where instrument.definition.kind.isObservable {
        instrument.beginCollection(for: reader)
      }
      return state.callbacks
    }
    let counts = Dictionary(callbacks.map { (ObjectIdentifier($0.instrument), 1) }, uniquingKeysWith: +)
    let runs = callbacks.map { callback in
      let shared = (counts[ObjectIdentifier(callback.instrument)] ?? 0) > 1
      return (callback: callback, list: callback.start(for: reader, token, shared: shared, until: limit, group))
    }
    _ = group.wait(timeout: limit)
    var reports: [ObjectIdentifier: [Instrument.Report]] = [:]
    var missing: Set<ObjectIdentifier> = []
    for (callback, list) in runs where !callback.isCancelled {
      let instrument = ObjectIdentifier(callback.instrument)
      if let tables = list?.take() {
        // A view can block after this point. Cancelling its callback must not hide the pending export.
        if tables.contains(where: { !$0.isEmpty }) {
          state.withLock { state in
            if callback.number > state.ownCallbackCount, !token.isRetired, !isStopped {
              state.pendingObservations[reader] = token
            }
          }
        }
        reports[instrument, default: []].append((callback.number, tables))
      } else if !token.isRetired {
        missing.insert(instrument)
        let name = callback.instrument.definition.name
        collection.problems.append(.timedOut(reason: "the callback of the instrument \(name) has not returned"))
      }
    }
    let instruments = state.withLock { $0.instruments }
    // A view of an observable instrument can measure with others, so these come first.
    for instrument in instruments where instrument.definition.kind.isObservable {
      let id = ObjectIdentifier(instrument)
      // For changes the views run now, and they are code of the application as the callbacks are.
      bind(token) {
        let metrics = instrument.observe(reports[id] ?? [], isComplete: !missing.contains(id), for: reader, token)
        collection.metrics += metrics.map { Recorded(item: $0, token: token) }
      }
    }
  }

  /// The exporter of `reader` has `collection`, or has said that it is lost. Call on `queue` before collecting again.
  func deliver(_ collection: Collection, to reader: Int, isFinal: Bool = false) {
    for (instrument, count) in collection.counts { instrument.deliver(count, to: reader) }
    state.withLock { state in
      state.pendingObservations[reader] = nil
      if isFinal { state.collected.insert(reader) }
    }
  }

  /// How many instruments have measured something that `reader` has not collected.
  func newsCount(for reader: Int) -> Int {
    state.withLock { $0.instruments }.count { $0.hasNews(for: reader) }
  }

  /// Whether the application loses something when `reader` does not collect any more. What libo11y measures itself is
  /// no such thing.
  func hasNews(for reader: Int) -> Bool {
    guard let token = gate.token else { return false }
    let observed = state.withLock {
      (!$0.collected.contains(reader) && $0.callbacks.count > $0.ownCallbackCount)
        || $0.pendingObservations[reader] === token
    }
    return observed || newsCount(for: reader) > 0
  }

  /// Forgets what was measured under a grant that has ended.
  func discard() {
    let (instruments, callbacks) = state.withLock { state in
      state.pendingObservations = state.pendingObservations.filter { !$0.value.isRetired }
      return (state.instruments, state.callbacks)
    }
    for callback in callbacks { callback.discard() }
    for instrument in instruments { instrument.discard() }
  }

  var isStopped: Bool { recording.hasEnded }

  func stopRecording(by deadline: DispatchTime = .now()) { recording.stop(by: deadline) }

  func addExporter(_ reader: Int) { state.withLock { _ = $0.exporters.insert(reader) } }

  func finishRecording(for reader: Int) {
    state.withLock { state in
      recording.finish(reader)
      state.exporters.remove(reader)
      if state.exporters.isEmpty { stopRecording() }
    }
  }

  /// Nobody collects any more. This frees what was measured and the callbacks, which can hold parts of the application.
  func stop() {
    stopRecording()
    let (instruments, callbacks) = state.withLock { state in
      state.pendingObservations = [:]
      defer { state.callbacks = [] }
      return (state.instruments, state.callbacks)
    }
    for instrument in instruments { instrument.stop() }
    for callback in callbacks { callback.cancel() }
  }
}

extension Instrument.Definition {
  fileprivate var withLowercaseName: Self {
    .init(scope: scope, name: name.lowercased(), kind: kind, unit: unit, description: description, isInteger: isInteger)
  }
}

/// What a callback reports in one collection. It has no more series than a metric can.
final class ObservationList: Sendable {
  private enum Phase { case open, finished, closed }

  private struct State {
    var tables: [ObservationTable]
    var phase = Phase.open

    mutating func close() {
      (phase, tables) = (.closed, [])
    }
  }

  private let instrument: Instrument
  private let reader: Int
  private let token: RecordingToken
  private let deadline: DispatchTime
  private let state: Lock<State>

  fileprivate init(
    _ instrument: Instrument, _ reader: Int, _ token: RecordingToken, shared: Bool, until deadline: DispatchTime
  ) {
    self.instrument = instrument
    self.reader = reader
    self.token = token
    self.deadline = deadline
    state = Lock(State(tables: instrument.makeTables(for: reader, shared: shared)))
  }

  func add(_ value: Telemetry.MetricValue, _ attributes: [String: AttributeValue]) {
    if token.isRetired { return close() }
    guard deadline > .now(), state.withLock({ $0.phase == .open }),
      let parts = instrument.parts(of: value, attributes, for: reader, token)
    else {
      return
    }
    let isAtLimit = state.withLock { state in
      guard state.phase == .open, !token.isRetired, !instrument.isStopped else { return false }
      var isAtLimit = false
      for (index, part) in parts.enumerated() {
        let result = state.tables[index].add(value, part)
        isAtLimit = isAtLimit || result
      }
      return isAtLimit
    }
    if isAtLimit { instrument.reachedLimit() }
  }

  var isFinished: Bool { state.withLock { $0.phase == .finished } }
  var isEmpty: Bool { state.withLock { $0.tables.allSatisfy(\.isEmpty) } }

  /// Decide here, since the collector can examine this report long after its deadline.
  fileprivate func finish() {
    state.withLock { state in
      guard state.phase == .open else { return }
      if deadline > .now() { state.phase = .finished } else { state.close() }
    }
  }

  /// Returns everything when the callback has returned. Otherwise nobody waits for it any more.
  fileprivate func take() -> [ObservationTable]? {
    state.withLock { state in
      defer { state.close() }
      return state.phase == .finished ? state.tables : nil
    }
  }

  /// Forgets everything and takes nothing more.
  fileprivate func close() { state.withLock { $0.close() } }

  fileprivate func discard() { if token.isRetired { close() } }
}

/// Code of the application that reports the values of an instrument.
final class ObservableCallback: Sendable {
  private struct State {
    /// nil once it is cancelled.
    var body: (@Sendable (ObservationList) -> Void)?
    /// What it reports to, or reported to in its last call.
    var list: ObservationList?
    var isRunning = false
  }

  /// Runs work that stays with a permission, also when that has ended.
  typealias Binder = @Sendable (RecordingToken, () -> Void) -> Void

  /// No other callback of the handle ever has it.
  let number: Int
  let instrument: Instrument
  private let bind: Binder
  /// Each callback has its own, so one that does not return holds up no other.
  private let queue = DispatchQueue(label: "ing.o11y.libo11y.callback", qos: .utility)
  private let state: Lock<State>

  fileprivate init(
    _ number: Int, _ instrument: Instrument, _ bind: @escaping Binder,
    _ body: @escaping @Sendable (ObservationList) -> Void
  ) {
    self.number = number
    self.instrument = instrument
    self.bind = bind
    state = Lock(State(body: body))
  }

  var isCancelled: Bool { state.withLock { $0.body == nil } }

  /// Calls the code, unless it is cancelled or has not returned from an earlier call.
  fileprivate func start(
    for reader: Int, _ token: RecordingToken, shared: Bool, until deadline: DispatchTime, _ group: DispatchGroup
  ) -> ObservationList? {
    guard deadline > .now() else { return nil }
    let list = ObservationList(instrument, reader, token, shared: shared, until: deadline)
    let body = state.withLock { state -> (@Sendable (ObservationList) -> Void)? in
      guard !state.isRunning, let body = state.body else { return nil }
      (state.list, state.isRunning) = (list, true)
      return body
    }
    guard let body else { return nil }
    group.enter()
    queue.async { [self] in
      if !token.isRetired, !instrument.isStopped, !isCancelled, deadline > .now() { bind(token) { body(list) } }
      list.finish()
      state.withLock { $0.isRunning = false }
      group.leave()
    }
    return list
  }

  /// Forgets what it has reported under a grant that has ended.
  fileprivate func discard() { state.withLock { $0.list }?.discard() }

  /// Lets go of the code. A call that has begun goes on, and nobody hears of it.
  fileprivate func cancel() {
    let (body, list) = state.withLock { state in
      defer { state.body = nil }
      return (state.body, state.list)
    }
    list?.close()
    instrument.remove(callback: number)
    // It can hold the last reference to an object of the application, whose end may use this instrument.
    withExtendedLifetime(body) {}
  }
}
