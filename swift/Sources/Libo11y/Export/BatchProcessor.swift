import Dispatch

/// Takes finished spans or log records.
package protocol TelemetryProcessor<Item>: Sendable {
  associatedtype Item: Sendable

  /// Stores `item`, unless `token` is retired.
  func add(_ item: Item, _ token: RecordingToken)

  /// Forgets everything that is stored. The gate has closed.
  func discard()
}

/// Sends batches of spans or log records.
package protocol TelemetryExporter<Item>: Sendable {
  associatedtype Item: Sendable

  /// Sends `batch` and calls `completion` once, on any thread. It must return soon. The processor starts no
  /// second export before the first has completed.
  func export(_ batch: [Item], completion: @escaping @Sendable (Result<Void, any Error>) -> Void)
}

/// Keeps items in a bounded queue and exports them in batches.
///
/// It works on a dispatch queue and not in a `Task`, so a program that blocks one of Swift's cooperative
/// threads cannot stop it.
package final class BatchProcessor<Item: Sendable>: TelemetryProcessor {
  struct Limits: Sendable, Equatable {
    var queueSize = 2048
    var batchSize = 512
    var delay: DispatchTimeInterval = .seconds(5)

    /// Reads the variables of the batch processor for spans (`BSP`) or for log records (`BLRP`). A value
    /// that is not a positive number has no effect.
    init(_ variables: [String: String] = [:], prefix: String = "BSP") {
      func read(_ name: String) -> Int? {
        variables["OTEL_\(prefix)_\(name)"].flatMap { Int(trimmed($0)) }.flatMap { $0 > 0 ? $0 : nil }
      }
      queueSize = read("MAX_QUEUE_SIZE") ?? queueSize
      batchSize = min(read("MAX_EXPORT_BATCH_SIZE") ?? batchSize, queueSize)
      if let milliseconds = read("SCHEDULE_DELAY") { delay = .milliseconds(milliseconds) }
    }
  }

  fileprivate struct State {
    var queue: [(item: Item, token: RecordingToken)] = []
    /// How many items were ever queued, and how many of those are done: exported, failed or discarded.
    var added = 0
    var done = 0
    var dropped = 0
    var failures = 0
    var isExporting = false
    var hasTimer = false
    var flushes: [Flush] = []
  }

  /// Someone waits until `target` items are done.
  fileprivate struct Flush {
    let target: Int
    let failuresBefore: Int
    let completion: @Sendable (_ succeeded: Bool) -> Void
  }

  private let exporter: any TelemetryExporter<Item>
  private let limits: Limits
  private let report: @Sendable (any Error) -> Void
  private let state = Lock(State())
  private let queue = DispatchQueue(label: "ing.o11y.libo11y.batch", qos: .utility)

  init(
    _ exporter: any TelemetryExporter<Item>, _ limits: Limits, report: @escaping @Sendable (any Error) -> Void
  ) {
    self.exporter = exporter
    self.limits = limits
    self.report = report
  }

  /// How many items did not fit in the queue.
  var droppedCount: Int { state.withLock { $0.dropped } }

  private enum AfterAdding { case nothing, export, wait }

  package func add(_ item: Item, _ token: RecordingToken) {
    let next: AfterAdding = state.withLock { state in
      // Closing the gate retires the token before it clears the queue, so this check under the lock decides.
      guard !token.isRetired else { return .nothing }
      guard state.queue.count < limits.queueSize else {
        state.dropped += 1
        return .nothing
      }
      state.queue.append((item, token))
      state.added += 1
      if state.queue.count >= limits.batchSize { return state.isExporting ? .nothing : .export }
      guard !state.hasTimer else { return .nothing }
      state.hasTimer = true
      return .wait
    }
    switch next {
    case .nothing: break
    case .export: queue.async { self.exportNext() }
    case .wait:
      queue.asyncAfter(deadline: .now() + limits.delay) { [weak self] in
        self?.state.withLock { $0.hasTimer = false }
        self?.exportNext()
      }
    }
  }

  package func discard() {
    let finished = state.withLock { state in
      state.done += state.queue.count
      state.queue = []
      return state.takeFinishedFlushes()
    }
    for flush in finished { flush() }
  }

  /// Calls `completion` once everything that was added before this call is done, with whether every export
  /// in that time succeeded.
  func flush(completion: @escaping @Sendable (_ succeeded: Bool) -> Void) {
    let finished = state.withLock { state in
      state.flushes.append(Flush(target: state.added, failuresBefore: state.failures, completion: completion))
      return state.takeFinishedFlushes()
    }
    for flush in finished { flush() }
    queue.async { self.exportNext() }
  }

  /// Exports one batch, when none is on its way.
  private func exportNext() {
    let (batch, finished): ([Item], [() -> Void]) = state.withLock { state in
      guard !state.isExporting else { return ([], []) }
      let taken = state.queue.prefix(limits.batchSize)
      state.queue.removeFirst(taken.count)
      let kept = taken.filter { !$0.token.isRetired }.map(\.item)
      state.done += taken.count - kept.count
      state.isExporting = !kept.isEmpty
      return (kept, state.takeFinishedFlushes())
    }
    for flush in finished { flush() }
    guard !batch.isEmpty else { return }
    exporter.export(batch) { result in
      if case .failure(let error) = result { self.report(error) }
      let (finished, continues) = self.state.withLock { state in
        state.isExporting = false
        state.done += batch.count
        if case .failure = result { state.failures += 1 }
        let continues = state.queue.count >= self.limits.batchSize || !state.flushes.isEmpty
        return (state.takeFinishedFlushes(), continues)
      }
      for flush in finished { flush() }
      if continues { self.queue.async { self.exportNext() } }
    }
  }
}

extension BatchProcessor.State {
  /// Removes the flushes that are done, and returns what completes them.
  fileprivate mutating func takeFinishedFlushes() -> [() -> Void] {
    let finished = flushes.filter { $0.target <= done }
    flushes.removeAll { $0.target <= done }
    return finished.map { flush in
      let succeeded = failures == flush.failuresBefore
      return { flush.completion(succeeded) }
    }
  }
}

/// Keeps everything in memory, for tests.
package final class MemoryProcessor<Item: Sendable>: TelemetryProcessor {
  private let state = Lock<[Item]>([])

  package init() {}

  package var items: [Item] { state.withLock { $0 } }

  package func add(_ item: Item, _ token: RecordingToken) {
    state.withLock { if !token.isRetired { $0.append(item) } }
  }

  package func discard() { state.withLock { $0 = [] } }
}
