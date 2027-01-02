import Dispatch

/// Collects metrics from a handle.
package protocol MetricReader: FlushableProcessor {
  var temporality: TemporalityPreference { get }

  /// Gives it the instruments of its handle, once. `number` is that of the reader there.
  func attach(to pipeline: MetricPipeline, number: Int)
}

/// Collects and exports the metrics of a handle at an interval, and when somebody flushes.
final class PeriodicMetricReader: MetricReader {
  /// How long a collection waits for callbacks. Later ones skip a callback that has not returned, so it costs this only
  /// once.
  private let patience: DispatchTimeInterval

  /// The interval in `variables`, or a minute. A value that is not a positive number of milliseconds has no effect.
  static func interval(_ variables: [String: String]) -> DispatchTimeInterval {
    let milliseconds = variables["OTEL_METRIC_EXPORT_INTERVAL"].flatMap { Int(trimmed($0)) } ?? 0
    return milliseconds > 0 ? .milliseconds(milliseconds) : .seconds(60)
  }

  let temporality: TemporalityPreference
  private let interval: DispatchTimeInterval
  private let batch: BatchProcessor<MetricData>
  private let report: @Sendable (any Error) -> Void
  private let source = Lock<(pipeline: MetricPipeline, number: Int)?>(nil)
  private enum Status { case running, closing, missedCollection }
  private let status = Lock(Status.running)

  init(
    _ exporter: any TelemetryExporter<MetricData>, _ temporality: TemporalityPreference,
    _ interval: DispatchTimeInterval,
    patience: DispatchTimeInterval = .seconds(2), report: @escaping @Sendable (any Error) -> Void
  ) {
    self.temporality = temporality
    self.interval = interval
    self.patience = patience
    self.report = report
    var limits = BatchProcessor<MetricData>.Limits()
    // What was collected goes out at once. The queue has room for several collections, because flushes can come while
    // a collector does not answer.
    (limits.delay, limits.queueSize) = (.nanoseconds(0), 10_000)
    batch = BatchProcessor(exporter, limits, report: report)
  }

  func attach(to pipeline: MetricPipeline, number: Int) {
    pipeline.addExporter(number)
    source.withLock { $0 = (pipeline, number) }
    waitForNextExport(on: pipeline.queue)
  }

  private func waitForNextExport(on queue: DispatchQueue) {
    queue.asyncAfter(deadline: .now() + interval) { [weak self, weak queue] in
      guard let self, let queue, status.withLock({ $0 == .running }) else { return }
      // While a collector does not answer, the metrics go on counting and nothing piles up.
      if batch.isIdle { collectNow(by: .now() + 60, nil) }
      waitForNextExport(on: queue)
    }
  }

  /// Hands everything to the exporter. `window` hears of what is missing. It runs on the queue of the pipeline.
  private func collectNow(
    by deadline: DispatchTime, _ window: FailureWindow?, isFinal: Bool = false, timedOut: () -> Void = {}
  ) {
    guard let (pipeline, number) = source.withLock({ $0 }) else { return }
    let now = DispatchTime.now()
    // A callback that hangs must leave time for the export of the others.
    let half = DispatchTime(
      uptimeNanoseconds: now.uptimeNanoseconds + (max(deadline, now).uptimeNanoseconds - now.uptimeNanoseconds) / 2)
    let collection = pipeline.collect(for: number, until: min(now + patience, half), isFinal: isFinal)
    if collection.interrupted { return timedOut() }
    for problem in collection.problems {
      if isFinal { batch.collectionTimedOut(problem) } else { window?.add(problem) }
    }
    // A delayed timer must not miss the pending measurements that deliver is about to clear.
    if deadline <= .now() { timedOut() }
    batch.add(collection.metrics)
    pipeline.deliver(collection, to: number, isFinal: isFinal)
  }

  /// Collects, and calls `next` when that is done or at `deadline`. `window` hears of what is missing.
  private func collect(
    by deadline: DispatchTime, _ window: FailureWindow, isFinal: Bool = false, then next: @escaping @Sendable () -> Void
  ) {
    guard let (pipeline, number) = source.withLock({ $0 }) else { return next() }
    // An export can fail before the collection is done.
    batch.watch(window)
    let finish = callingOnce { [batch, report, status] (isInTime: Bool) in
      if isFinal, !isInTime { pipeline.finishRecording(for: number) }
      if !isInTime, pipeline.hasNews(for: number) {
        let error = Telemetry.ExportError.timedOut(reason: "the metrics were not collected in time")
        window.add(error)
        if isFinal {
          status.withLock { $0 = .missedCollection }
          batch.collectionTimedOut()
        }
        report(error)
      }
      next()
    }
    // A flush can arrive after the final timeout. Check for pending measurements now,
    // before teardown can clear them while the flush waits on the collection queue.
    if deadline <= .now() || status.withLock({ $0 == .missedCollection }) { return finish(false) }
    let endTimer = DispatchQueue.timers.async(atDeadline: deadline) { finish(false) }
    pipeline.queue.async { [self] in
      // Another collection can have taken all the time, and nobody waits for this one any more.
      let isInTime = deadline > .now()
      if isInTime { collectNow(by: deadline, window, isFinal: isFinal) { finish(false) } }
      endTimer()
      finish(isInTime)
    }
  }

  var isQuick: Bool { true }

  func flush(by deadline: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void) {
    collect(by: deadline, window) { [batch] in batch.flush(by: deadline, window, completion: completion) }
  }

  func shutdown(
    by deadline: DispatchTime, latest: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
  ) {
    status.withLock { $0 = .closing }
    // An export that waits for its next try does not wait for the callbacks too.
    batch.watch(window)
    batch.stopExporter(by: deadline, latest: latest)
    collect(by: deadline, window, isFinal: true) { [batch] in
      batch.shutdown(by: deadline, latest: latest, window, completion: completion)
    }
  }

  func discard() { batch.discard() }

  func abandon() {
    let isLate = status.withLock { status in
      defer { status = .closing }
      return status != .running
    }
    // After a shutdown the report has said it.
    let count = isLate ? 0 : source.withLock { $0 }.map { $0.pipeline.newsCount(for: $0.number) } ?? 0
    batch.abandon()
    if count > 0 { report(Telemetry.ExportError.abandoned(count: count)) }
  }
}

/// Collects when a test asks for it.
package final class MemoryMetricReader: MetricReader {
  package let temporality: TemporalityPreference
  private let patience: DispatchTimeInterval
  private let source = Lock<(pipeline: MetricPipeline, number: Int)?>(nil)

  package init(_ temporality: TemporalityPreference = .cumulative, patience: DispatchTimeInterval = .seconds(60)) {
    self.temporality = temporality
    self.patience = patience
  }

  package func attach(to pipeline: MetricPipeline, number: Int) { source.withLock { $0 = (pipeline, number) } }

  /// Calls the callbacks and returns what this reader has not collected yet, or the totals.
  package func collect() -> [MetricData] {
    guard let (pipeline, number) = source.withLock({ $0 }) else { return [] }
    return pipeline.queue.sync {
      let collection = pipeline.collect(for: number, until: .now() + patience)
      pipeline.deliver(collection, to: number)
      return collection.metrics.filter { !$0.token.isRetired }.map(\.item)
    }
  }

  package var isQuick: Bool { true }
  package func discard() {}
  package func flush(
    by deadline: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
  ) { completion() }
  package func shutdown(
    by deadline: DispatchTime, latest: DispatchTime, _ window: FailureWindow, completion: @escaping @Sendable () -> Void
  ) { completion() }
}
