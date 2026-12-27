import Dispatch

/// Takes finished spans or log records.
package protocol TelemetryProcessor<Item>: Sendable {
  associatedtype Item: Sendable

  /// Stores `item`, unless `token` is retired.
  func add(_ item: Item, _ token: RecordingToken)

  /// Forgets what is stored with a retired token. The gate has closed, and may be open again.
  func discard()
}

/// Sends batches of spans or log records.
package protocol TelemetryExporter<Item>: Sendable {
  associatedtype Item: Sendable

  /// Sends `batch` and calls `completion` once, on any thread. It must return soon. It checks `token` where
  /// it commits the send, because the gate can close until then. The processor starts no second export
  /// before the first has completed.
  func export(
    _ batch: [Item], _ token: RecordingToken, completion: @escaping @Sendable (Result<Void, any Error>) -> Void)
}

/// Keeps items in a bounded queue and exports them in batches.
///
/// It works on a dispatch queue and not in a `Task`, so a program that blocks one of Swift's cooperative
/// threads cannot stop it.
package final class BatchProcessor<Item: Sendable>: TelemetryProcessor {
  struct Limits: Sendable, Equatable {
    var queueSize = 2048
    var batchSize = 512
    var delay: DispatchTimeInterval

    /// Reads the variables of the batch processor for spans (`BSP`) or for log records (`BLRP`). A value
    /// that is not a positive number has no effect.
    init(_ variables: [String: String] = [:], prefix: String = "BSP") {
      func read(_ name: String) -> Int? {
        variables["OTEL_\(prefix)_\(name)"].flatMap { Int(trimmed($0)) }.flatMap { $0 > 0 ? $0 : nil }
      }
      delay = prefix == "BLRP" ? .seconds(1) : .seconds(5)
      queueSize = read("MAX_QUEUE_SIZE") ?? queueSize
      batchSize = min(read("MAX_EXPORT_BATCH_SIZE") ?? batchSize, queueSize)
      if let milliseconds = read("SCHEDULE_DELAY") { delay = .milliseconds(milliseconds) }
    }
  }

  fileprivate struct State {
    var queue: [(item: Item, token: RecordingToken)] = []
    /// How many items were ever queued.
    var added = 0
    /// While an export is on its way, how many items came before its first one.
    var exportStart: Int?
    var dropped = 0
    var failures = 0
    var hasTimer = false
    /// Whether the delay has passed for what is in the queue.
    var isDue = false
    var flushes: [Flush] = []
  }

  /// Someone waits until the first `target` items are done.
  fileprivate struct Flush {
    let target: Int
    let failuresBefore: Int
    let completion: @Sendable (_ succeeded: Bool) -> Void
  }

  private let exporter: any TelemetryExporter<Item>
  private let limits: Limits
  private let report: @Sendable (any Error) -> Void
  private let state = Lock(State())
  let queue = DispatchQueue(label: "ing.o11y.libo11y.batch", qos: .utility)

  init(
    _ exporter: any TelemetryExporter<Item>, _ limits: Limits, report: @escaping @Sendable (any Error) -> Void
  ) {
    self.exporter = exporter
    self.limits = limits
    self.report = report
  }

  /// How many items did not fit in the queue.
  var droppedCount: Int { state.withLock { $0.dropped } }

  package func add(_ item: Item, _ token: RecordingToken) {
    let step: Step = state.withLock { state in
      // Closing the gate retires the token before it clears the queue, so this check under the lock decides.
      guard !token.isRetired else { return .nothing }
      guard state.queue.count < limits.queueSize else {
        state.dropped += 1
        return .nothing
      }
      state.queue.append((item, token))
      state.added += 1
      return state.nextStep(limits)
    }
    take(step)
  }

  package func discard() {
    let finished = state.withLock { state in
      state.queue.removeAll { $0.token.isRetired }
      if state.queue.isEmpty { state.isDue = false }
      return state.takeFinishedFlushes()
    }
    for flush in finished { flush() }
  }

  /// Calls `completion` once everything that was added before this call is done, with whether every export
  /// in that time succeeded.
  func flush(completion: @escaping @Sendable (_ succeeded: Bool) -> Void) {
    let (finished, step) = state.withLock { state in
      state.flushes.append(Flush(target: state.added, failuresBefore: state.failures, completion: completion))
      return (state.takeFinishedFlushes(), state.nextStep(limits))
    }
    take(step)
    for flush in finished { flush() }
  }

  fileprivate enum Step { case nothing, export, wait }

  private func take(_ step: Step) {
    switch step {
    case .nothing: break
    case .export: queue.async { self.exportNext() }
    case .wait:
      queue.asyncAfter(deadline: .now() + limits.delay) { [weak self] in
        guard let self else { return }
        self.take(
          self.state.withLock { state in
            state.hasTimer = false
            state.isDue = !state.queue.isEmpty
            return state.nextStep(self.limits)
          })
      }
    }
  }

  /// Exports one batch, unless an earlier call has already sent what this one was for.
  private func exportNext() {
    let (batch, token, finished): ([Item], RecordingToken?, [() -> Void]) = state.withLock { state in
      guard state.exportStart == nil else { return ([], nil, []) }
      // A gate has one token at a time, so retired items are always the oldest. They are done, and wait for
      // no export of what came after them.
      state.queue.removeFirst(state.queue.prefix { $0.token.isRetired }.count)
      if state.queue.isEmpty { state.isDue = false }
      let finished = state.takeFinishedFlushes()
      guard state.isReady(limits), let token = state.queue.first?.token else {
        return ([], nil, finished)
      }
      let batch = state.queue.prefix(limits.batchSize).prefix { $0.token === token }.map(\.item)
      state.exportStart = state.finishedCount
      state.queue.removeFirst(batch.count)
      // What stays behind has waited as long.
      state.isDue = state.isDue && !state.queue.isEmpty
      return (batch, token, finished)
    }
    if let token { exporter.export(batch, token) { self.finish($0) } }
    for flush in finished { flush() }
  }

  private func finish(_ result: Result<Void, any Error>) {
    let (finished, step) = state.withLock { state in
      state.exportStart = nil
      if case .failure = result { state.failures += 1 }
      return (state.takeFinishedFlushes(), state.nextStep(limits))
    }
    take(step)
    if case .failure(let error) = result { report(error) }
    for flush in finished { flush() }
  }
}

extension BatchProcessor.State {
  /// How many of the first items are done, which means exported, failed or discarded. What is discarded
  /// behind an export counts only after that export.
  fileprivate var finishedCount: Int { exportStart ?? added - queue.count }

  /// Whether a batch can go out now.
  fileprivate func isReady(_ limits: BatchProcessor.Limits) -> Bool {
    exportStart == nil && !queue.isEmpty && (queue.count >= limits.batchSize || isDue || !flushes.isEmpty)
  }

  /// What to do now. While there are items in the queue, there is a timer or their delay has passed. So an
  /// export that turns out to have nothing to send needs no other one after it.
  fileprivate mutating func nextStep(_ limits: BatchProcessor.Limits) -> BatchProcessor.Step {
    if isReady(limits) { return .export }
    guard !queue.isEmpty, !hasTimer, !isDue else { return .nothing }
    hasTimer = true
    return .wait
  }

  /// Removes the flushes that are done, and returns what completes them.
  fileprivate mutating func takeFinishedFlushes() -> [() -> Void] {
    let count = finishedCount
    let finished = flushes.filter { $0.target <= count }
    flushes.removeAll { $0.target <= count }
    return finished.map { flush in
      let succeeded = failures == flush.failuresBefore
      return { flush.completion(succeeded) }
    }
  }
}

/// Keeps everything in memory, for tests.
package final class MemoryProcessor<Item: Sendable>: TelemetryProcessor {
  private let state = Lock<[(item: Item, token: RecordingToken)]>([])

  package init() {}

  package var items: [Item] { state.withLock { $0.map(\.item) } }

  package func add(_ item: Item, _ token: RecordingToken) {
    state.withLock { if !token.isRetired { $0.append((item, token)) } }
  }

  package func discard() { state.withLock { $0.removeAll { $0.token.isRetired } } }
}
