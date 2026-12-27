import Dispatch

/// Takes finished spans or log records.
package protocol TelemetryProcessor<Item>: FlushableProcessor {
  associatedtype Item: Sendable

  /// Stores `item`, unless `token` is retired.
  func add(_ item: Item, _ token: RecordingToken)
}

/// What a processor of any kind of item can do.
package protocol FlushableProcessor: Sendable {
  /// Whether `flush` and `shutdown` return at once, whatever happens. Others run on a queue of their own.
  var isQuick: Bool { get }

  /// Forgets what is stored with a retired token, and stops sending it. The gate has closed, and may be open
  /// again.
  func discard()

  /// Calls `completion` once everything that was added before this call is done, with what failed until then, or
  /// at `deadline`. What is on its way then goes on.
  func flush(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void)

  /// Takes no more items, and calls `completion` once all others are done, or at `deadline`. Nothing is sent
  /// after that.
  func shutdown(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void)

  /// The handle is gone. Nobody waits for anything any more.
  func abandon()
}

extension FlushableProcessor {
  package var isQuick: Bool { false }
  package func abandon() {}
}

/// The failed exports of a flush. Many batches can fail in one way, so only the first five errors that differ
/// are here, and the others are counted.
package struct ExportFailures: Sendable {
  package private(set) var errors: [any Error] = []
  package private(set) var otherCount = 0

  package init() {}

  package mutating func add(_ error: any Error) {
    let text = String(reflecting: error)
    if errors.count < 5, !errors.contains(where: { String(reflecting: $0) == text }) {
      errors.append(error)
    } else {
      otherCount += 1
    }
  }

  package var isEmpty: Bool { errors.isEmpty }

  /// The errors, and one more that counts the others.
  package var summary: [any Error] {
    errors + (otherCount > 0 ? [Telemetry.ExportError.others(count: otherCount)] : [])
  }
}

/// An item and the permission it was made with.
package struct Recorded<Item: Sendable>: Sendable {
  package let item: Item
  package let token: RecordingToken
}

/// Sends batches of spans or log records.
package protocol TelemetryExporter<Item>: Sendable {
  associatedtype Item: Sendable

  /// Sends `batch` and calls `completion` once, on any thread. It must return soon. It checks every token
  /// where it commits the send, because a gate can close until then, and sends nothing with a retired one. The
  /// processor starts no second export before the first has completed.
  func export(_ batch: [Recorded<Item>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void)

  /// Stops sending items with a retired token. Others in the same batch still go out.
  func discard()

  /// Completes the export that is on its way, and every later one, by `deadline`.
  func stop(by deadline: DispatchTime)

  /// Ends everything at once.
  func abandon()

  /// What the export that is on its way has run into, or an empty text.
  var problem: String { get }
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
    /// `index` is how many items were queued before this one.
    var queue: [(index: Int, recorded: Recorded<Item>)] = []
    /// Whether an item in the queue can lose its permission, which no item of a server can.
    var canRetire = false
    /// How many items were ever queued.
    var added = 0
    /// While an export is on its way, the index of its first item.
    var exportStart: Int?
    var dropped = 0
    /// How many of `dropped` the error handler has heard of.
    var reportedDropped = 0
    /// Whether it takes no more items.
    var isClosed = false
    /// Whether nobody is left to hear of a failure.
    var isAbandoned = false
    var hasTimer = false
    /// The number of the timer that counts. A timer of items that are gone says nothing about later ones.
    var timer = 0
    /// Whether the delay has passed for what is in the queue.
    var isDue = false
    var flushes: [Flush] = []
    /// How many flushes there were.
    var flushCount = 0
  }

  /// Someone waits until the first `target` items are done.
  fileprivate struct Flush {
    let number: Int
    let target: Int
    var failures = ExportFailures()
    let completion: @Sendable (ExportFailures) -> Void
    /// Ends the timer of its deadline.
    var endTimer: (@Sendable () -> Void)?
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
    let (finished, step): ([() -> Void], Step) = state.withLock { state in
      // Closing the gate retires the token before it clears the queue, so this check under the lock decides.
      guard !token.isRetired, !state.isClosed else { return ([], .nothing) }
      var finished: [() -> Void] = []
      // The gate of another handle clears only the queues of that handle.
      if state.queue.count >= limits.queueSize, state.canRetire { finished = state.removeRetired() }
      guard state.queue.count < limits.queueSize else {
        state.dropped += 1
        return (finished, .nothing)
      }
      state.queue.append((state.added, Recorded(item: item, token: token)))
      state.added += 1
      state.canRetire = state.canRetire || token.canRetire
      return (finished, state.nextStep(limits))
    }
    take(step)
    for flush in finished { flush() }
  }

  package func discard() {
    let finished = state.withLock { $0.removeRetired() }
    exporter.discard()
    for flush in finished { flush() }
  }

  package var isQuick: Bool { true }

  package func shutdown(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void) {
    state.withLock { $0.isClosed = true }
    // The flush comes first, so it hears of what the exporter gives up at once. It ends a moment later, so it also
    // hears of what the exporter gives up at the deadline.
    flush(by: deadline + .milliseconds(30), isLast: true, completion)
    exporter.stop(by: deadline)
  }

  package func abandon() {
    let (finished, count) = state.withLock { state in
      let count = state.added - state.finishedCount
      (state.isClosed, state.isAbandoned) = (true, true)
      state.forgetQueue()
      return (state.takeFinishedFlushes(), count)
    }
    exporter.abandon()
    if count > 0 { report(Telemetry.ExportError.abandoned(count: count)) }
    for flush in finished { flush() }
  }

  package func flush(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void) {
    flush(by: deadline, isLast: false, completion)
  }

  /// After the last flush nothing is sent any more.
  private func flush(
    by deadline: DispatchTime, isLast: Bool, _ completion: @escaping @Sendable (ExportFailures) -> Void
  ) {
    let (number, finished, isWaiting, step) = state.withLock { state in
      state.flushCount += 1
      let number = state.flushCount
      state.flushes.append(Flush(number: number, target: state.added, completion: completion))
      let finished = state.takeFinishedFlushes()
      return (number, finished, state.flushes.contains { $0.number == number }, state.nextStep(limits))
    }
    take(step)
    for flush in finished { flush() }
    guard isWaiting else { return }
    // An export that is on its way keeps the processor, so without one there is nobody left to tell.
    let endTimer = queue.async(atDeadline: deadline) { [weak self] in
      guard let self else { return }
      let late: Flush? = state.withLock { state in
        if isLast { state.forgetQueue() }
        guard let index = state.flushes.firstIndex(where: { $0.number == number }) else { return nil }
        return state.flushes.remove(at: index)
      }
      guard var late else { return }
      late.failures.add(Telemetry.ExportError.timedOut(reason: exporter.problem))
      late.completion(late.failures)
    }
    let isStillWaiting = state.withLock { state in
      guard let index = state.flushes.firstIndex(where: { $0.number == number }) else { return false }
      state.flushes[index].endTimer = endTimer
      return true
    }
    if !isStillWaiting { endTimer() }
  }

  fileprivate enum Step { case nothing, export, wait(timer: Int) }

  private func take(_ step: Step) {
    switch step {
    case .nothing: break
    case .export: queue.async { self.exportNext() }
    case .wait(let timer):
      queue.asyncAfter(deadline: .now() + limits.delay) { [weak self] in
        guard let self else { return }
        self.take(
          self.state.withLock { state in
            guard state.timer == timer else { return .nothing }
            state.hasTimer = false
            state.isDue = true
            return state.nextStep(self.limits)
          })
      }
    }
  }

  /// Exports one batch, unless an earlier call has already sent what this one was for.
  private func exportNext() {
    let (batch, finished): ([Recorded<Item>], [() -> Void]) = state.withLock { state in
      guard state.exportStart == nil else { return ([], []) }
      // Retired items are done, and wait for no export of what came after them.
      let finished = state.removeRetired()
      guard state.isReady(limits) else { return ([], finished) }
      let batch = state.queue.prefix(limits.batchSize).map(\.recorded)
      state.exportStart = state.finishedCount
      state.queue.removeFirst(batch.count)
      // What stays behind keeps the timer, or counts as having waited as long.
      state.stopTimerIfEmpty()
      return (batch, finished)
    }
    if !batch.isEmpty { exporter.export(batch) { self.finish($0) } }
    for flush in finished { flush() }
  }

  private func finish(_ result: Result<Void, any Error>) {
    let (finished, step, dropped, isAbandoned) = state.withLock { state in
      state.exportStart = nil
      if case .failure(let error) = result {
        for index in state.flushes.indices { state.flushes[index].failures.add(error) }
      }
      let dropped = state.dropped - state.reportedDropped
      state.reportedDropped = state.dropped
      return (state.takeFinishedFlushes(), state.nextStep(limits), dropped, state.isAbandoned)
    }
    if isAbandoned { return finished.forEach { $0() } }
    take(step)
    if case .failure(let error) = result { report(error) }
    if dropped > 0 { report(Telemetry.ExportError.queueFull(count: dropped)) }
    for flush in finished { flush() }
  }
}

extension BatchProcessor.State {
  /// How many of the first items are done, which means exported, failed or discarded. What is discarded
  /// behind an export counts only after that export.
  fileprivate var finishedCount: Int { exportStart ?? queue.first?.index ?? added }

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
    return .wait(timer: timer)
  }

  /// Forgets the items that have lost their permission, and returns what completes the flushes that are done.
  fileprivate mutating func removeRetired() -> [() -> Void] {
    queue.removeAll { $0.recorded.token.isRetired }
    stopTimerIfEmpty()
    return takeFinishedFlushes()
  }

  /// Forgets everything that is not on its way.
  fileprivate mutating func forgetQueue() {
    queue = []
    stopTimerIfEmpty()
  }

  fileprivate mutating func stopTimerIfEmpty() {
    guard queue.isEmpty else { return }
    (hasTimer, isDue, canRetire) = (false, false, false)
    timer += 1
  }

  /// Removes the flushes that are done, and returns what completes them.
  fileprivate mutating func takeFinishedFlushes() -> [() -> Void] {
    let count = finishedCount
    let finished = flushes.filter { $0.target <= count }
    flushes.removeAll { $0.target <= count }
    return finished.map { flush in
      {
        flush.endTimer?()
        flush.completion(flush.failures)
      }
    }
  }
}

/// Keeps everything in memory, for tests.
package final class MemoryProcessor<Item: Sendable>: TelemetryProcessor {
  private let state = Lock<[(item: Item, token: RecordingToken)]>([])

  package init() {}

  package var items: [Item] {
    state.withLock { stored in
      stored.removeAll { $0.token.isRetired }
      return stored.map(\.item)
    }
  }

  package func add(_ item: Item, _ token: RecordingToken) {
    state.withLock { if !token.isRetired { $0.append((item, token)) } }
  }

  package func discard() { state.withLock { $0.removeAll { $0.token.isRetired } } }

  package var isQuick: Bool { true }

  package func flush(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void) {
    completion(ExportFailures())
  }

  package func shutdown(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void) {
    completion(ExportFailures())
  }
}
