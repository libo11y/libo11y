import Dispatch

/// Takes finished spans, log records or metrics.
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

  /// Calls `completion` once everything that was added before this call is done, or at `deadline`. What is on its
  /// way then goes on. Every export that fails until `window` closes is in it, also one that `completion` did not
  /// wait for.
  func flush(by deadline: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void)

  /// Takes no more items, and calls `completion` once all others are done. Nothing is sent after `deadline`, and
  /// `completion` is called by `latest`, a moment later, so it can still hear of what ended at the deadline.
  func shutdown(
    by deadline: DispatchTime, latest: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
  )

  /// The handle is gone. Nobody waits for anything any more.
  func abandon()
}

extension FlushableProcessor {
  package var isQuick: Bool { false }
  package func abandon() {}
}

/// Collects the exports that fail while a flush or a shutdown lasts.
package final class FailureWindow: Sendable {
  private let state = Lock((failures: ExportFailures(), isClosed: false))

  package init() {}

  package var failures: ExportFailures { state.withLock { $0.failures } }
  var isClosed: Bool { state.withLock { $0.isClosed } }

  package func add(_ error: any Error, export: Int? = nil) {
    state.withLock { if !$0.isClosed { $0.failures.add(error, export: export) } }
  }

  func addTimeout() { state.withLock { if !$0.isClosed { $0.failures.addTimeout() } } }
  package func close() { state.withLock { $0.isClosed = true } }
}

/// The failed exports of a flush. Many batches can fail in one way, so only the first five errors that differ
/// are here, and the others are counted.
package struct ExportFailures: Sendable {
  package private(set) var errors: [any Error] = []
  package private(set) var otherCount = 0

  package init() {}

  /// The last export that ran out of time, and what its timeout said. Several clocks can end one export.
  private var timedOutExport: (number: Int, reason: String)?
  /// Where that timeout is, unless it is one of the others.
  private var timeoutIndex: Int?
  /// Whether time ran out for anything, also when that only counts.
  private var hasTimeout = false

  /// `export` is the number of the export that failed, when it is known.
  package mutating func add(_ error: any Error, export: Int? = nil) {
    if case .timedOut? = error as? Telemetry.ExportError { hasTimeout = true }
    guard let export, case .timedOut(let reason)? = error as? Telemetry.ExportError else {
      _ = insert(error)
      return
    }
    if let known = timedOutExport, known.number == export {
      // The first clock may know the least. Then the later one replaces it.
      guard known.reason.isEmpty, !reason.isEmpty else { return }
      if let timeoutIndex { errors.remove(at: timeoutIndex) } else { otherCount -= 1 }
    }
    timedOutExport = (export, reason)
    timeoutIndex = insert(error)
  }

  /// Returns where the error is, or nil when it only counts.
  private mutating func insert(_ error: any Error) -> Int? {
    let text = String(reflecting: error)
    guard errors.count < 5, !errors.contains(where: { String(reflecting: $0) == text }) else {
      otherCount += 1
      return nil
    }
    errors.append(error)
    return errors.count - 1
  }

  /// Adds that time ran out, unless a timeout says it already.
  mutating func addTimeout() {
    if !hasTimeout { add(Telemetry.ExportError.timedOut(reason: "")) }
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

/// Sends batches of spans, log records or metrics.
package protocol TelemetryExporter<Item>: Sendable {
  associatedtype Item: Sendable

  /// Sends `batch` and calls `completion` once, on any thread. It must return soon. It checks every token
  /// where it commits the send, because a gate can close until then, and sends nothing with a retired one. The
  /// processor starts no second export before the first has completed.
  func export(_ batch: [Recorded<Item>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void)

  /// Stops sending items with a retired token. Others in the same batch still go out.
  func discard()

  /// Ends the export that is on its way, and every later one, at `deadline`, and completes it by `latest`.
  func stop(by deadline: DispatchTime, latest: DispatchTime)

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
    /// The permissions of its items.
    var exportTokens: [RecordingToken] = []
    var dropped = 0
    /// How many of `dropped` the error handler has heard of.
    var reportedDropped = 0
    /// Whether it takes no more items.
    var isClosed = false
    /// When a shutdown ends.
    var end: DispatchTime?
    /// Whether the exporter does not know `end` yet, and gets no batch before it does.
    var isHeld = false
    var isExporterStopped = false
    /// Whether nobody is left to hear of a failure.
    var isAbandoned = false
    var hasTimer = false
    /// The number of the timer that counts. A timer of items that are gone says nothing about later ones.
    var timer = 0
    /// Whether the delay has passed for what is in the queue.
    var isDue = false
    var flushes: [Flush] = []
    /// Who wants to hear of a failure.
    var windows: [FailureWindow] = []
    /// How many flushes there were.
    var flushCount = 0
  }

  /// Someone waits until the first `target` items are done.
  fileprivate struct Flush {
    let number: Int
    let target: Int
    let completion: @Sendable () -> Void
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
      state.append(Recorded(item: item, token: token))
      return (finished, state.nextStep(limits))
    }
    take(step)
    for flush in finished { flush() }
  }

  /// Whether nothing waits and nothing is on its way.
  var isIdle: Bool { state.withLock { $0.exportStart == nil && $0.queue.isEmpty } }

  /// Has `window` hear of every failure from now on, for a flush that needs time before it can begin.
  func watch(_ window: FailureWindow) { state.withLock { $0.watch(window) } }

  /// A flush waiting behind the last collection cannot retry a missed callback.
  func collectionTimedOut(_ problem: Telemetry.ExportError? = nil) {
    state.withLock { state in
      for window in state.windows {
        if let problem { window.add(problem) } else { window.addTimeout() }
      }
    }
  }

  /// Stores all of `items` before the next batch begins. What does not fit is a failure of the flushes that wait for
  /// it.
  func add(_ items: [Recorded<Item>]) {
    let (finished, step): ([() -> Void], Step) = state.withLock { state in
      if state.isClosed {
        // A shutdown has ended meanwhile, and its own report does not reach the flush that waits for these.
        if items.contains(where: { !$0.token.isRetired }) { for window in state.windows { window.addTimeout() } }
        return ([], .nothing)
      }
      let isTight = state.queue.count + items.count > limits.queueSize && state.canRetire
      let finished = isTight ? state.removeRetired() : []
      let before = state.dropped
      for recorded in items where !recorded.token.isRetired {
        if state.queue.count < limits.queueSize { state.append(recorded) } else { state.dropped += 1 }
      }
      let count = state.dropped - before
      if count > 0 { for window in state.windows { window.add(Telemetry.ExportError.queueFull(count: count)) } }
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

  package func shutdown(
    by deadline: DispatchTime, latest: DispatchTime, _ window: FailureWindow,
    completion: @escaping @Sendable () -> Void
  ) {
    flush(by: latest, end: deadline, window, completion) { stopExporter(by: deadline, latest: latest) }
  }

  /// Tells the exporter once when a shutdown ends, which also ends its wait for another try. The processor still takes
  /// items.
  func stopExporter(by deadline: DispatchTime, latest: DispatchTime) {
    let isFirst = state.withLock { state in
      defer { state.isExporterStopped = true }
      return !state.isExporterStopped
    }
    guard isFirst else { return }
    // It has half of the time after the deadline, so the flush also hears of what it gives up then.
    let between = latest.uptimeNanoseconds - min(deadline, latest).uptimeNanoseconds
    exporter.stop(
      by: deadline, latest: DispatchTime(uptimeNanoseconds: latest.uptimeNanoseconds - between / 2))
  }

  package func abandon() {
    let (finished, count, dropped) = state.withLock { state in
      // What has lost its permission is no loss.
      let finished = state.removeRetired()
      // After a shutdown the report has said it.
      let count = state.isClosed ? 0 : state.queue.count + state.exportTokens.count { !$0.isRetired }
      (state.isClosed, state.isAbandoned) = (true, true)
      _ = state.forgetQueue()
      return (finished + state.takeFinishedFlushes(), count, state.takeDropped())
    }
    exporter.abandon()
    if dropped > 0 { report(Telemetry.ExportError.queueFull(count: dropped)) }
    if count > 0 { report(Telemetry.ExportError.abandoned(count: count)) }
    for flush in finished { flush() }
  }

  package func flush(
    by deadline: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
  ) { flush(by: deadline, end: nil, window, completion) }

  /// `end` is the end of a shutdown. After it nothing is sent any more. `stop` tells the exporter, which happens once
  /// this flush would hear of what it gives up, and before it gets another batch.
  private func flush(
    by deadline: DispatchTime, end: DispatchTime?, _ window: FailureWindow,
    _ completion: @escaping @Sendable () -> Void, stop: () -> Void = {}
  ) {
    let (number, finished, isWaiting, step, dropped, isForgotten) = state.withLock { state in
      // An export can end at any moment, and forgets the queue after the end. The window has to hear of that.
      if let end { (state.isClosed, state.end, state.isHeld) = (true, end, true) }
      state.watch(window)
      state.flushCount += 1
      let number = state.flushCount
      state.flushes.append(Flush(number: number, target: state.added, completion: completion))
      // An export that is on its way does this when it ends, or the timer of this flush does.
      let isForgotten = state.exportStart == nil && state.forgetQueueIfOver()
      let finished = state.takeFinishedFlushes()
      // With nothing left to export, nothing else would say it.
      let dropped = state.takeDropped()
      return (
        number, finished, state.flushes.contains { $0.number == number }, state.nextStep(limits), dropped, isForgotten
      )
    }
    if end != nil {
      // An export that was due before can still come to the queue, and finds nothing until this is done.
      stop()
      take(
        state.withLock { state in
          state.isHeld = false
          return state.nextStep(limits)
        })
    }
    take(step)
    if isForgotten { report(Telemetry.ExportError.timedOut(reason: "")) }
    if dropped > 0 { report(Telemetry.ExportError.queueFull(count: dropped)) }
    for flush in finished { flush() }
    guard isWaiting else { return }
    // An export that is on its way keeps the processor, so without one there is nobody left to tell.
    let endTimer = queue.async(atDeadline: deadline) { [weak self] in
      guard let self else { return }
      let problem = exporter.problem
      let (finished, isForgotten): ([() -> Void], Bool) = state.withLock { state in
        var finished: [() -> Void] = []
        if let index = state.flushes.firstIndex(where: { $0.number == number }) {
          finished.append(state.flushes.remove(at: index).completion)
          window.add(Telemetry.ExportError.timedOut(reason: problem), export: state.exportStart)
        }
        guard end != nil else { return (finished, false) }
        let isForgotten = state.forgetQueue()
        return (finished + state.takeFinishedFlushes(), isForgotten)
      }
      if isForgotten { report(Telemetry.ExportError.timedOut(reason: problem)) }
      for flush in finished { flush() }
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
    let (batch, finished, isForgotten): ([Recorded<Item>], [() -> Void], Bool) = state.withLock { state in
      guard state.exportStart == nil else { return ([], [], false) }
      // The queue can come to this late, when a shutdown is over.
      let isForgotten = state.forgetQueueIfOver()
      // Retired items are done, and wait for no export of what came after them.
      let finished = state.removeRetired()
      guard state.isReady(limits) else { return ([], finished, isForgotten) }
      let batch = state.queue.prefix(limits.batchSize).map(\.recorded)
      state.exportStart = state.finishedCount
      state.exportTokens = batch.map(\.token)
      state.queue.removeFirst(batch.count)
      // What stays behind keeps the timer, or counts as having waited as long.
      state.stopTimerIfEmpty()
      return (batch, finished, false)
    }
    if !batch.isEmpty { exporter.export(batch) { self.finish($0) } }
    if isForgotten { report(Telemetry.ExportError.timedOut(reason: "")) }
    for flush in finished { flush() }
  }

  private func finish(_ result: Result<Void, any Error>) {
    let (finished, step, dropped, isAbandoned, isForgotten) = state.withLock { state in
      let export = state.exportStart
      (state.exportStart, state.exportTokens) = (nil, [])
      state.windows.removeAll(where: \.isClosed)
      if case .failure(let error) = result { for window in state.windows { window.add(error, export: export) } }
      let isForgotten = state.forgetQueueIfOver()
      return (
        state.takeFinishedFlushes(), state.nextStep(limits), state.takeDropped(), state.isAbandoned, isForgotten
      )
    }
    if isAbandoned { return finished.forEach { $0() } }
    take(step)
    if case .failure(let error) = result { report(error) }
    if isForgotten { report(Telemetry.ExportError.timedOut(reason: "")) }
    if dropped > 0 { report(Telemetry.ExportError.queueFull(count: dropped)) }
    for flush in finished { flush() }
  }
}

extension BatchProcessor.State {
  fileprivate mutating func watch(_ window: FailureWindow) {
    windows.removeAll(where: \.isClosed)
    if !windows.contains(where: { $0 === window }) { windows.append(window) }
  }

  fileprivate mutating func append(_ recorded: Recorded<Item>) {
    queue.append((added, recorded))
    added += 1
    canRetire = canRetire || recorded.token.canRetire
  }

  /// How many of the first items are done, which means exported, failed or discarded. What is discarded
  /// behind an export counts only after that export.
  fileprivate var finishedCount: Int { exportStart ?? queue.first?.index ?? added }

  /// Whether a batch can go out now.
  fileprivate func isReady(_ limits: BatchProcessor.Limits) -> Bool {
    exportStart == nil && !isHeld && !queue.isEmpty && (queue.count >= limits.batchSize || isDue || !flushes.isEmpty)
  }

  /// What to do now. While there are items in the queue, there is a timer or their delay has passed. So an
  /// export that turns out to have nothing to send needs no other one after it.
  fileprivate mutating func nextStep(_ limits: BatchProcessor.Limits) -> BatchProcessor.Step {
    if isReady(limits) { return .export }
    guard !isHeld, !queue.isEmpty, !hasTimer, !isDue else { return .nothing }
    hasTimer = true
    return .wait(timer: timer)
  }

  /// Forgets the items that have lost their permission, and returns what completes the flushes that are done.
  fileprivate mutating func removeRetired() -> [() -> Void] {
    queue.removeAll { $0.recorded.token.isRetired }
    stopTimerIfEmpty()
    return takeFinishedFlushes()
  }

  /// Forgets everything that is not on its way, tells the windows, and returns whether anything is lost.
  fileprivate mutating func forgetQueue() -> Bool {
    let isLoss = queue.contains { !$0.recorded.token.isRetired }
    // One error says enough for all that was never sent.
    if isLoss { for window in windows { window.addTimeout() } }
    queue = []
    stopTimerIfEmpty()
    return isLoss
  }

  /// Forgets them when the shutdown has ended.
  fileprivate mutating func forgetQueueIfOver() -> Bool {
    if let end, end <= .now() { forgetQueue() } else { false }
  }

  /// How many items did not fit since the error handler last heard of it.
  fileprivate mutating func takeDropped() -> Int {
    defer { reportedDropped = dropped }
    return dropped - reportedDropped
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
        flush.completion()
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

  package func flush(
    by deadline: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
  ) { completion() }

  package func shutdown(
    by deadline: DispatchTime, latest: DispatchTime, _ window: FailureWindow,
    completion: @escaping @Sendable () -> Void
  ) { completion() }
}
