import Dispatch
import Libo11yPolicy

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
    /// The scopes and the names of all metrics in lower case, which is how OpenTelemetry compares names.
    var names: Set<[String]> = []
    var callbacks: [ObservableCallback] = []
    /// How many of the first callbacks are of libo11y itself.
    var ownCallbackCount = 0
    var isStopped = false
  }

  private let settings: Settings
  private let policy: SensitivityPolicy
  private let gate: RecordingGate
  let report: @Sendable (any Error) -> Void
  private let state = Lock(State())
  /// Collections run here, one after another. While one waits for a callback it holds up a thread, but no caller.
  let queue = DispatchQueue(label: "ing.o11y.libo11y.metrics", qos: .utility)

  init(
    _ settings: Settings, _ policy: SensitivityPolicy, _ gate: RecordingGate,
    report: @escaping @Sendable (any Error) -> Void
  ) {
    self.settings = settings
    self.policy = policy
    self.gate = gate
    self.report = report
  }

  /// The instrument that `definition` describes, which is an existing one when it is the same but for the case of its
  /// name. Returns nil for a name that no metric can have, and that is reported.
  func instrument(_ definition: Instrument.Definition, buckets: [Double]? = nil) -> Instrument? {
    guard Instrument.Definition.isValid(name: definition.name) else {
      report(
        MetricProblem(description: "no instrument can have the name \(definition.name.prefix(80)). It measures nothing")
      )
      return nil
    }
    var problems: [String] = []
    let instrument = state.withLock { state in
      let key = definition.withLowercaseName
      if let index = state.indices[key] { return state.instruments[index] }
      let streams = MetricStream.all(for: definition, buckets: buckets, settings.views) { problems.append($0) }
      for stream in streams where !state.names.insert([definition.scope, stream.name.lowercased()]).inserted {
        problems.append("two instruments make the metric \(stream.name). Both are sent")
      }
      let instrument = Instrument(
        definition, streams, settings.temporalities.map { $0.temporality(of: definition.kind) }, policy,
        settings.filter,
        state.isStopped ? nil : gate.token, report: report)
      state.indices[key] = state.instruments.count
      state.instruments.append(instrument)
      return instrument
    }
    for problem in problems { report(MetricProblem(description: problem)) }
    return instrument
  }

  /// Has `body` called at each collection. Returns what ends that.
  func observe(
    _ instrument: Instrument, _ body: @escaping @Sendable (ObservationList) -> Void
  ) -> ObservableCallback {
    let callback = ObservableCallback(instrument, body)
    // Without a reader nothing would ever call it.
    if !settings.temporalities.isEmpty { state.withLock { if !$0.isStopped { $0.callbacks.append(callback) } } }
    return callback
  }

  /// Every callback until now is one of libo11y itself.
  func finishOwnCallbacks() { state.withLock { $0.ownCallbackCount = $0.callbacks.count } }

  func remove(_ callback: ObservableCallback) {
    state.withLock { $0.callbacks.removeAll { $0 === callback } }
  }

  /// What a reader gets from one collection.
  struct Collection {
    var metrics: [Recorded<MetricData>] = []
    var problems: [Telemetry.ExportError] = []
  }

  /// Calls the callbacks, waits for them until `limit`, and returns what `reader` has not collected yet, or the
  /// totals. Call it on `queue`.
  func collect(for reader: Int, until limit: DispatchTime) -> Collection {
    var collection = Collection()
    guard let token = gate.token else { return collection }
    let (group, callbacks) = (DispatchGroup(), state.withLock { $0.callbacks })
    let runs = callbacks.map { (callback: $0, result: $0.start(group)) }
    _ = group.wait(timeout: limit)
    var reports: [ObjectIdentifier: [Instrument.Report]] = [:]
    for (callback, result) in runs {
      if let observations = result?.withLock({ $0 }) {
        reports[ObjectIdentifier(callback.instrument), default: []].append(
          .init(callback: ObjectIdentifier(callback), observations: observations))
      } else {
        let name = callback.instrument.definition.name
        collection.problems.append(.timedOut(reason: "the callback of the instrument \(name) has not returned"))
      }
    }
    // A callback can have made new ones, and what it measured with others counts too.
    let time = Clock.now()
    for instrument in state.withLock({ $0.instruments }) {
      let metrics = instrument.collect(reports[ObjectIdentifier(instrument)] ?? [], for: reader, token, at: time)
      collection.metrics += metrics.map { Recorded(item: $0, token: token) }
    }
    for problem in collection.problems { report(problem) }
    return collection
  }

  /// How many instruments have measured something that `reader` has not collected.
  func newsCount(for reader: Int) -> Int {
    state.withLock { $0.instruments }.count { $0.hasNews(for: reader) }
  }

  /// Whether the application loses something when `reader` does not collect any more. What libo11y measures itself is
  /// no such thing.
  func hasNews(for reader: Int) -> Bool {
    gate.token != nil
      && (state.withLock { $0.callbacks.count > $0.ownCallbackCount } || newsCount(for: reader) > 0)
  }

  /// Forgets what was measured under a grant that has ended.
  func discard() { for instrument in state.withLock({ $0.instruments }) { instrument.discard() } }

  /// Nobody collects any more. This frees what was measured and the callbacks, which can hold parts of the application.
  func stop() {
    let instruments = state.withLock { state in
      (state.isStopped, state.callbacks) = (true, [])
      return state.instruments
    }
    for instrument in instruments { instrument.stop() }
  }
}

extension Instrument.Definition {
  fileprivate var withLowercaseName: Self {
    .init(scope: scope, name: name.lowercased(), kind: kind, unit: unit, description: description, isInteger: isInteger)
  }
}

/// What a callback reports in one collection.
final class ObservationList: Sendable {
  private let state = Lock<[Instrument.Observation]?>([])

  func add(_ observation: Instrument.Observation) { state.withLock { $0?.append(observation) } }

  /// Returns everything, and takes nothing more.
  fileprivate func close() -> [Instrument.Observation] { state.withLock { $0.take() } ?? [] }
}

/// Code of the application that reports the values of an instrument.
final class ObservableCallback: Sendable {
  let instrument: Instrument
  private let body: @Sendable (ObservationList) -> Void
  /// Each callback has its own, so one that does not return holds up no other.
  private let queue = DispatchQueue(label: "ing.o11y.libo11y.callback", qos: .utility)
  private let isRunning = Lock(false)

  init(_ instrument: Instrument, _ body: @escaping @Sendable (ObservationList) -> Void) {
    self.instrument = instrument
    self.body = body
  }

  /// Calls the code, unless it has not returned from an earlier call. The result has what it reported once it returns.
  fileprivate func start(_ group: DispatchGroup) -> Lock<[Instrument.Observation]?>? {
    let isStarted = isRunning.withLock { isRunning in
      defer { isRunning = true }
      return !isRunning
    }
    guard isStarted else { return nil }
    let result = Lock<[Instrument.Observation]?>(nil)
    group.enter()
    queue.async { [self] in
      let list = ObservationList()
      body(list)
      let observations = list.close()
      result.withLock { $0 = observations }
      isRunning.withLock { $0 = false }
      group.leave()
    }
    return result
  }
}
