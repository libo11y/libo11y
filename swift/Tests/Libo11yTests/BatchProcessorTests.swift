import Dispatch
import Foundation
import Testing

@testable import Libo11y

/// Keeps each export waiting until the test completes it. A test completes every one, because an export that
/// never ends keeps its processor.
private final class ManualExporter: TelemetryExporter {
  private struct State {
    var batches: [[Int]] = []
    var tokens: [RecordingToken] = []
    var discards = 0
    var isAbandoned = false
    var end: DispatchTime?
    var completions: [@Sendable (Result<Void, any Error>) -> Void] = []
  }
  private let state = Lock(State())

  func export(
    _ batch: [Recorded<Int>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void
  ) {
    state.withLock {
      $0.tokens += batch.map(\.token)
      $0.batches.append(batch.map(\.item))
      $0.completions.append(completion)
    }
  }

  func discard() { state.withLock { $0.discards += 1 } }
  func stop(by deadline: DispatchTime, latest: DispatchTime) {
    state.withLock { $0.end = deadline }
    if failsOnStop { state.withLock { $0.completions.removeFirst() }(.failure(Failed())) }
  }
  func abandon() { state.withLock { $0.isAbandoned = true } }
  var isAbandoned: Bool { state.withLock { $0.isAbandoned } }
  let problem = "refused"
  private let failsOnStop: Bool
  init(failsOnStop: Bool = false) { self.failsOnStop = failsOnStop }

  var discards: Int { state.withLock { $0.discards } }
  var end: DispatchTime? { state.withLock { $0.end } }
  var batches: [[Int]] { state.withLock { $0.batches } }
  var tokens: [RecordingToken] { state.withLock { $0.tokens } }

  /// Completes the oldest export once there is one.
  func complete(_ result: Result<Void, any Error> = .success(())) async throws {
    try await eventually { !self.state.withLock { $0.completions.isEmpty } }
    state.withLock { $0.completions.removeFirst() }(result)
  }
}

private struct Failed: Error {
  var number = 0
}

extension FlushableProcessor {
  /// Gives what failed until everything was done.
  func flush(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void) {
    let window = FailureWindow()
    flush(by: deadline, window) { completion(window.failures) }
  }

  func shutdown(by deadline: DispatchTime, completion: @escaping @Sendable (ExportFailures) -> Void) {
    let window = FailureWindow()
    shutdown(by: deadline, latest: deadline + .milliseconds(100), window) { completion(window.failures) }
  }
}

/// Waits up to 2 minutes for `condition`, because a machine can be very busy under a sanitizer.
func eventually(_ condition: () -> Bool) async throws {
  for _ in 0..<24_000 {
    if condition() { return }
    try await Task.sleep(nanoseconds: 5_000_000)
  }
  try #require(condition())
}

@Suite struct BatchProcessorTests {
  private let token = RecordingGate.alwaysOpen().token

  private func processor(
    _ exporter: ManualExporter, size: Int = 4, batch: Int = 2, delay: DispatchTimeInterval = .seconds(600),
    report: @escaping @Sendable (any Error) -> Void = { _ in }
  ) -> BatchProcessor<Int> {
    var limits = BatchProcessor<Int>.Limits()
    (limits.queueSize, limits.batchSize, limits.delay) = (size, batch, delay)
    return BatchProcessor(exporter, limits, report: report)
  }

  @Test func exportsAFullBatchAndDropsWhatDoesNotFit() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter)
    let token = try #require(token)
    processor.add(1, token)
    #expect(exporter.batches.isEmpty)
    processor.add(2, token)
    try await eventually { exporter.batches == [[1, 2]] }
    for item in 3...7 { processor.add(item, token) }
    #expect(processor.droppedCount == 1 && exporter.batches.count == 1, "one export at a time")
    try await exporter.complete()
    try await exporter.complete()
    try await eventually { exporter.batches == [[1, 2], [3, 4], [5, 6]] }
    try await exporter.complete()
  }

  @Test func exportsAfterTheDelay() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, delay: .milliseconds(20))
    processor.add(1, try #require(token))
    try await eventually { exporter.batches == [[1]] }
    try await exporter.complete()
  }

  @Test func aDelayThatEndsDuringAnExportStillCounts() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, delay: .milliseconds(20))
    let token = try #require(token)
    for item in 1...3 { processor.add(item, token) }
    try await eventually { exporter.batches == [[1, 2]] }
    try await Task.sleep(nanoseconds: 60_000_000)
    try await exporter.complete()
    try await exporter.complete()
    #expect(exporter.batches == [[1, 2], [3]])
  }

  /// An item that arrives during an export, after the first delay has passed, has a delay of its own.
  @Test func anItemThatArrivesDuringAnExportWaitsOnlyItsDelay() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, delay: .seconds(2))
    let token = try #require(token)
    for item in 1...2 { processor.add(item, token) }
    try await eventually { exporter.batches == [[1, 2]] }
    try await Task.sleep(nanoseconds: 2_200_000_000)
    processor.add(3, token)
    try await Task.sleep(nanoseconds: 2_200_000_000)
    let completed = Clock.monotonic()
    try await exporter.complete()
    try await exporter.complete()
    #expect(exporter.batches == [[1, 2], [3]] && Clock.monotonic() - completed < 2_000_000_000)
  }

  /// Several items can ask for the same export before it starts.
  @Test func sendsNoSmallBatchBeforeItsTime() async throws {
    final class ImmediateExporter: TelemetryExporter {
      let sizes = Lock<[Int]>([])
      func export(
        _ batch: [Recorded<Int>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void
      ) {
        sizes.withLock { $0.append(batch.count) }
        completion(.success(()))
      }
      func discard() {}
      func stop(by deadline: DispatchTime, latest: DispatchTime) {}
      func abandon() {}
      let problem = ""
    }
    let exporter = ImmediateExporter()
    var limits = BatchProcessor<Int>.Limits()
    (limits.batchSize, limits.delay) = (10, .seconds(600))
    let processor = BatchProcessor(exporter, limits) { _ in }
    let token = try #require(token)
    processor.queue.sync { for item in 0..<25 { processor.add(item, token) } }
    for _ in 0..<50 { processor.queue.sync {} }
    #expect(exporter.sizes.withLock { $0 } == [10, 10])
  }

  /// What is left behind retired items still gets its delay.
  @Test func anItemBehindRetiredOnesKeepsItsDelay() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10, batch: 2, delay: .milliseconds(20))
    try processor.queue.sync {
      for item in 1...2 { processor.add(item, try #require(gate.token)) }
      gate.close()
      gate.open()
      processor.add(3, try #require(gate.token))
    }
    try await exporter.complete()
    #expect(exporter.batches == [[3]])
  }

  @Test func eachDelayStartsAfterTheLastExport() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, delay: .milliseconds(500))
    let token = try #require(token)
    processor.add(1, token)
    try await eventually { exporter.batches == [[1]] }
    try await exporter.complete()
    processor.add(2, token)
    processor.queue.sync {}
    #expect(exporter.batches == [[1]], "the first delay says nothing about the second item")
    try await exporter.complete()
    #expect(exporter.batches == [[1], [2]])
  }

  /// A timer of items that are gone says nothing about later ones.
  @Test func anOldTimerSendsNothingEarly() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, delay: .milliseconds(600))
    let token = try #require(token)
    for item in 1...2 { processor.add(item, token) }
    try await exporter.complete()
    try await Task.sleep(nanoseconds: 400_000_000)
    let added = Clock.monotonic()
    processor.add(3, token)
    try await exporter.complete()
    #expect(exporter.batches == [[1, 2], [3]] && Clock.monotonic() - added >= 600_000_000)
  }

  /// What can no longer be sent takes no room from what can.
  @Test func aFullQueueForgetsRetiredItemsFirst() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let own = try #require(token)
    // The permission of a server's work that continues the work of an app.
    var provenance = Provenance()
    provenance.add(try #require(gate.token))
    let other = provenance.joined(to: own)
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 2, batch: 2)
    let results = Lock<[Bool]>([])
    processor.queue.sync {
      for item in 1...2 { processor.add(item, other) }
      processor.flush(by: .now() + 60) { failures in results.withLock { $0.append(failures.isEmpty) } }
      gate.close()
      for item in 3...5 { processor.add(item, own) }
      #expect(processor.droppedCount == 1 && results.withLock { $0 } == [true])
    }
    try await exporter.complete()
    #expect(exporter.batches == [[3, 4]])
  }

  /// Items of another handle can lose their permission anywhere in the queue.
  @Test func leavesOutARetiredItemInTheMiddle() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let (own, other) = (try #require(token), try #require(gate.token))
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10, batch: 10)
    let results = Lock<[Int]>([])
    processor.queue.sync {
      processor.add(1, own)
      processor.flush(by: .now() + 60) { _ in results.withLock { $0.append(1) } }
      processor.add(2, other)
      processor.add(3, own)
      gate.close()
      processor.discard()
      #expect(results.withLock { $0 }.isEmpty, "the first item is still waiting")
    }
    try await exporter.complete()
    try await eventually { results.withLock { $0 } == [1] }
    #expect(exporter.batches == [[1, 3]])
  }

  /// What a later grant sends says nothing about a flush of the one before.
  @Test func aFlushDoesNotGetTheResultOfALaterGrant() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10, batch: 5, delay: .milliseconds(20))
    let results = Lock<[Bool]>([])
    // The processor starts its work only after all of this.
    try processor.queue.sync {
      processor.add(1, try #require(gate.token))
      processor.flush(by: .now() + 60) { failures in results.withLock { $0.append(failures.isEmpty) } }
      gate.close()
      gate.open()
      processor.add(2, try #require(gate.token))
    }
    try await eventually { exporter.batches == [[2]] && results.withLock { $0 } == [true] }
    try await exporter.complete(.failure(Failed()))
    #expect(results.withLock { $0 } == [true])
  }

  /// What is discarded behind an export does not end a wait for that export.
  @Test func discardingDoesNotEndAFlushEarly() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let exporter = ManualExporter()
    let processor = processor(exporter)
    let token = try #require(gate.token)
    for item in 1...2 { processor.add(item, token) }
    try await eventually { exporter.batches == [[1, 2]] }
    let results = Lock<[Bool]>([])
    processor.flush(by: .now() + 60) { failures in results.withLock { $0.append(failures.isEmpty) } }
    for item in 3...4 { processor.add(item, token) }
    processor.flush(by: .now() + 60) { failures in results.withLock { $0.append(failures.isEmpty) } }
    gate.close()
    processor.discard()
    processor.queue.sync {}
    #expect(results.withLock { $0 }.isEmpty)
    try await exporter.complete(.failure(Failed()))
    try await eventually { results.withLock { $0 } == [false, false] }
  }

  /// The gate can open again before the processor forgets what was stored.
  @Test func onlyRetiredItemsAreForgotten() async throws {
    let gate = RecordingGate.closed()
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10, batch: 2)
    gate.open()
    let old = try #require(gate.token)
    for item in 1...2 { processor.add(item, old) }
    try await eventually { exporter.batches == [[1, 2]] }
    for item in 3...4 { processor.add(item, old) }
    gate.close()
    gate.open()
    processor.add(5, try #require(gate.token))
    // Two retired items make a batch of nothing, and the flush goes on behind them.
    let flushed = Lock(false)
    processor.flush(by: .now() + 60) { _ in flushed.withLock { $0 = true } }
    try await exporter.complete()
    try await exporter.complete()
    try await eventually { flushed.withLock { $0 } }
    #expect(exporter.batches == [[1, 2], [5]])
    processor.add(6, try #require(gate.token))
    processor.discard()
    processor.flush(by: .now() + 60) { _ in }
    try await exporter.complete()
    #expect(exporter.batches.last == [6])
  }

  /// The exporter gets the token, so it can still refuse when the gate closes after the batch is taken.
  @Test func theExporterGetsTheTokenOfItsBatch() async throws {
    let gate = RecordingGate.closed()
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10, batch: 10)
    for item in 1...2 {
      gate.open()
      processor.add(item, try #require(gate.token))
      if item == 1 { gate.close() }
    }
    let token = try #require(gate.token)
    processor.flush(by: .now() + 60) { _ in }
    try await exporter.complete()
    #expect(exporter.batches == [[2]] && exporter.tokens.first === token)
    gate.close()
    #expect(exporter.tokens.first?.isRetired == true)
  }

  @Test func aFlushCoversWhatCameBeforeIt() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10)
    let token = try #require(token)
    for item in 1...3 { processor.add(item, token) }
    let results = Lock<[String]>([])
    processor.flush(by: .now() + 60) { failures in results.withLock { $0.append("first \(failures.isEmpty)") } }
    processor.queue.sync {}
    #expect(exporter.batches == [[1, 2]], "a flush starts no second export")
    processor.add(4, token)
    processor.flush(by: .now() + 60) { failures in results.withLock { $0.append("second \(failures.isEmpty)") } }
    try await exporter.complete()
    #expect(results.withLock { $0 }.isEmpty)
    try await exporter.complete(.failure(Failed()))
    try await eventually { results.withLock { $0 } == ["first false", "second false"] }
    #expect(exporter.batches == [[1, 2], [3, 4]])
    processor.flush(by: .now() + 60) { failures in results.withLock { $0.append("third \(failures.isEmpty)") } }
    #expect(results.withLock { $0.last } == "third true", "nothing is waiting")
  }

  @Test func aClosedGateEmptiesTheQueue() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let old = try #require(gate.token)
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 1)
    processor.add(1, old)
    let flushed = Lock(false)
    gate.close()
    processor.discard()
    processor.add(2, old)
    gate.open()
    processor.add(3, try #require(gate.token))
    processor.flush(by: .now() + 60) { _ in flushed.withLock { $0 = true } }
    try await exporter.complete()
    try await eventually { flushed.withLock { $0 } }
    #expect(exporter.batches == [[3]])
  }

  @Test func aRetiredItemInTheQueueIsNotSentAndDoesNotHoldAFlush() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10, batch: 5)
    processor.add(1, try #require(gate.token))
    gate.close()
    let flushed = Lock(false)
    processor.flush(by: .now() + 60) { _ in flushed.withLock { $0 = true } }
    try await eventually { flushed.withLock { $0 } }
    #expect(exporter.batches.isEmpty)
  }

  @Test func aShutdownSendsWhatIsLeftAndTakesNothingMore() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10)
    let token = try #require(token)
    for item in 1...3 { processor.add(item, token) }
    let deadline = DispatchTime.now() + 60
    let failures = Lock<ExportFailures?>(nil)
    processor.shutdown(by: deadline) { found in failures.withLock { $0 = found } }
    processor.add(4, token)
    #expect(exporter.end == deadline)
    try await exporter.complete()
    try await exporter.complete(.failure(Failed()))
    try await eventually { failures.withLock { $0 != nil } }
    #expect(exporter.batches == [[1, 2], [3]] && failures.withLock { $0?.errors.first is Failed })
    let isDone = Lock(false)
    processor.flush(by: .now() + 60) { found in isDone.withLock { $0 = found.isEmpty } }
    #expect(isDone.withLock { $0 }, "nothing came after it")
  }

  /// An exporter can give up at once when there is no time left.
  @Test func aShutdownHearsOfWhatItEnds() async throws {
    let exporter = ManualExporter(failsOnStop: true)
    let processor = processor(exporter)
    let token = try #require(token)
    for item in 1...2 { processor.add(item, token) }
    try await eventually { !exporter.batches.isEmpty }
    let failures = Lock<ExportFailures?>(nil)
    processor.shutdown(by: .now() + 60) { found in failures.withLock { $0 = found } }
    try await eventually { failures.withLock { $0?.errors.first is Failed } }
  }

  @Test func aFlushEndsAtItsDeadlineAndTheExportGoesOn() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, size: 10)
    let token = try #require(token)
    for item in 1...3 { processor.add(item, token) }
    try await eventually { exporter.batches == [[1, 2]] }
    let results = Lock<[ExportFailures]>([])
    let start = Clock.monotonic()
    processor.flush(by: .now() + 4) { failures in results.withLock { $0.append(failures) } }
    processor.flush(by: .now() + 60) { failures in results.withLock { $0.append(failures) } }
    try await exporter.complete(.failure(Failed()))
    try await eventually { results.withLock { $0.count } == 1 }
    #expect(Clock.monotonic() - start >= 4_000_000_000)
    let errors = results.withLock { $0.first?.errors } ?? []
    #expect(errors.count == 2 && errors.first is Failed)
    #expect(errors.last as? Telemetry.ExportError == .timedOut(reason: "refused"))
    try await exporter.complete()
    try await eventually { results.withLock { $0.count } == 2 }
    #expect(exporter.batches == [[1, 2], [3]] && results.withLock { $0.last?.errors.count } == 1)
  }

  /// After a shutdown that ran out of time, nothing starts any more.
  @Test func aShutdownForgetsWhatItCouldNotSend() async throws {
    let (exporter, reported) = (ManualExporter(), Lock(0))
    let processor = processor(exporter, size: 10, delay: .milliseconds(1)) { _ in reported.withLock { $0 += 1 } }
    let token = try #require(token)
    // Its timer runs on the same queue, so it cannot send a part of the first batch.
    processor.queue.sync { for item in 1...5 { processor.add(item, token) } }
    try await eventually { exporter.batches.count == 1 }
    let failures = Lock<ExportFailures?>(nil)
    processor.shutdown(by: .now() + 0.05) { found in failures.withLock { $0 = found } }
    try await eventually { failures.withLock { $0 != nil } }
    try await exporter.complete(.failure(Failed()))
    try await Task.sleep(nanoseconds: 100_000_000)
    processor.queue.sync {}
    #expect(exporter.batches == [[1, 2]] && reported.withLock { $0 } == 2, "the export, and what was never sent")
  }

  /// The export that is on its way ends at the deadline, and nothing comes after it.
  @Test(arguments: [false, true]) func aShutdownStartsNothingAfterItsDeadline(_ succeeds: Bool) async throws {
    let (exporter, reported) = (ManualExporter(), Lock(0))
    let processor = processor(exporter, size: 10, batch: 1) { _ in reported.withLock { $0 += 1 } }
    let token = try #require(token)
    for item in 1...5 { processor.add(item, token) }
    try await eventually { exporter.batches.count == 1 }
    let window = FailureWindow()
    let isDone = Lock(false)
    processor.shutdown(by: .now(), latest: .now() + 600, window) { isDone.withLock { $0 = true } }
    try await exporter.complete(succeeds ? .success(()) : .failure(Failed()))
    try await eventually { isDone.withLock { $0 } }
    #expect(exporter.batches.count == 1 && window.failures.summary.count == (succeeds ? 1 : 2), "\(window.failures)")
    try await eventually { reported.withLock { $0 } == (succeeds ? 1 : 2) }
  }

  /// The export that is on its way can end while a shutdown begins.
  @Test func aShutdownThatMeetsTheEndOfAnExportMissesNothing() async throws {
    final class QuickExporter: TelemetryExporter {
      let sent = Lock(0)
      func export(_ batch: [Recorded<Int>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void) {
        sent.withLock { $0 += 1 }
        DispatchQueue.global().async { completion(.success(())) }
      }
      func discard() {}
      func stop(by deadline: DispatchTime, latest: DispatchTime) {}
      func abandon() {}
      let problem = ""
    }
    let token = try #require(token)
    for round in 0..<2_000 {
      let (exporter, window, isDone) = (QuickExporter(), FailureWindow(), Lock(false))
      var limits = BatchProcessor<Int>.Limits()
      (limits.batchSize, limits.delay) = (1, .seconds(600))
      let processor = BatchProcessor(exporter, limits) { _ in }
      for item in 0..<8 { processor.add(item, token) }
      for _ in 0..<round % 50 { _ = DispatchTime.now() }
      processor.shutdown(by: .now(), latest: .now() + 600, window) { isDone.withLock { $0 = true } }
      try await eventually { isDone.withLock { $0 } }
      try #require(exporter.sent.withLock { $0 } == 8 || !window.failures.isEmpty, "round \(round)")
    }
  }

  @Test func aProcessorWithoutAHandleSaysWhatIsLost() async throws {
    let (exporter, reported) = (ManualExporter(), Lock<[Telemetry.ExportError]>([]))
    let processor = processor(exporter, size: 10) { error in
      if let error = error as? Telemetry.ExportError { reported.withLock { $0.append(error) } }
    }
    let token = try #require(token)
    for item in 1...5 { processor.add(item, token) }
    try await eventually { exporter.batches.count == 1 }
    processor.abandon()
    #expect(exporter.isAbandoned && reported.withLock { $0 } == [.abandoned(count: 5)])
    try await exporter.complete(.failure(Failed()))
    processor.queue.sync {}
    #expect(exporter.batches.count == 1 && reported.withLock { $0.count } == 1)
    processor.abandon()
    #expect(reported.withLock { $0.count } == 1, "there is nothing left")
  }

  /// Nobody tells this processor that the gate of another handle has closed.
  @Test func whatLostItsGrantIsNotCalledLost() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let reported = Lock(0)
    let processor = processor(ManualExporter(), size: 10, batch: 10) { _ in reported.withLock { $0 += 1 } }
    for item in 1...2 { processor.add(item, try #require(gate.token)) }
    gate.close()
    processor.abandon()
    #expect(reported.withLock { $0 } == 0)
  }

  /// The exporter leaves such items out while the batch is on its way.
  @Test func whatLostItsGrantDuringAnExportIsNotCalledLost() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let (exporter, reported) = (ManualExporter(), Lock<[Telemetry.ExportError]>([]))
    let processor = processor(exporter, size: 10) { error in
      if let error = error as? Telemetry.ExportError { reported.withLock { $0.append(error) } }
    }
    processor.add(1, try #require(gate.token))
    processor.add(2, try #require(token))
    try await eventually { exporter.batches == [[1, 2]] }
    gate.close()
    processor.abandon()
    #expect(reported.withLock { $0 } == [.abandoned(count: 1)])
    try await exporter.complete()
  }

  @Test func whatWasSentIsNotCalledLost() async throws {
    let (exporter, reported) = (ManualExporter(), Lock(0))
    let processor = processor(exporter) { _ in reported.withLock { $0 += 1 } }
    let token = try #require(token)
    for item in 1...2 { processor.add(item, token) }
    try await exporter.complete()
    processor.abandon()
    #expect(reported.withLock { $0 } == 0 && exporter.batches == [[1, 2]])
  }

  /// A shutdown forgets what lost its grant, and that is no loss.
  @Test func aShutdownDoesNotReportWhatLostItsGrant() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let (exporter, reported, window, isDone) = (ManualExporter(), Lock(0), FailureWindow(), Lock(false))
    let processor = processor(exporter, size: 10, batch: 1) { _ in reported.withLock { $0 += 1 } }
    processor.add(1, try #require(token))
    try await eventually { exporter.batches == [[1]] }
    processor.add(2, try #require(gate.token))
    processor.shutdown(by: .now(), latest: .now() + 600, window) { isDone.withLock { $0 = true } }
    // Nobody tells this processor that the gate of another handle has closed.
    gate.close()
    try await exporter.complete()
    try await eventually { isDone.withLock { $0 } }
    #expect(window.failures.isEmpty && reported.withLock { $0 } == 0 && exporter.batches == [[1]])
  }

  /// No later export is there to say it.
  @Test func aProcessorWithoutAHandleSaysWhatDidNotFit() async throws {
    let (exporter, reported) = (ManualExporter(), Lock<[Telemetry.ExportError]>([]))
    let processor = processor(exporter, size: 2) { error in
      if let error = error as? Telemetry.ExportError { reported.withLock { $0.append(error) } }
    }
    let token = try #require(token)
    processor.queue.sync { for item in 1...5 { processor.add(item, token) } }
    try await eventually { exporter.batches.count == 1 }
    processor.abandon()
    processor.abandon()
    #expect(reported.withLock { $0 } == [.queueFull(count: 3), .abandoned(count: 2)])
    try await exporter.complete()
    processor.queue.sync {}
    #expect(reported.withLock { $0.count } == 2)
  }

  /// A flush can wait longer than the shutdown that ends it, and what is lost was in both.
  @Test func aFlushHearsOfWhatAShutdownForgets() async throws {
    let (exporter, reported) = (ManualExporter(), Lock<[Telemetry.ExportError]>([]))
    let processor = processor(exporter, size: 10, batch: 1) { error in
      if let error = error as? Telemetry.ExportError { reported.withLock { $0.append(error) } }
    }
    let token = try #require(token)
    for item in 1...2 { processor.add(item, token) }
    try await eventually { exporter.batches == [[1]] }
    let (flushed, ended) = (Lock<ExportFailures?>(nil), Lock<ExportFailures?>(nil))
    processor.flush(by: .now() + 600) { found in flushed.withLock { $0 = found } }
    processor.shutdown(by: .now()) { found in ended.withLock { $0 = found } }
    try await eventually { ended.withLock { $0 != nil } }
    // The export still succeeds, after the timer of the shutdown.
    try await exporter.complete()
    try await eventually { flushed.withLock { $0 != nil } }
    let want = Telemetry.ExportError.timedOut(reason: "")
    #expect(flushed.withLock { $0?.errors.compactMap { $0 as? Telemetry.ExportError } } == [want])
    #expect(ended.withLock { $0?.errors.count } == 1 && exporter.batches == [[1]])
    try await eventually { reported.withLock { $0 } == [.timedOut(reason: "refused")] }
  }

  /// The report of the shutdown has said it.
  @Test func aHandleThatWasShutDownIsNotCalledAbandoned() async throws {
    let (exporter, reported) = (ManualExporter(), Lock(0))
    let processor = processor(exporter, size: 10) { error in
      if case .abandoned? = error as? Telemetry.ExportError { reported.withLock { $0 += 1 } }
    }
    let token = try #require(token)
    for item in 1...4 { processor.add(item, token) }
    try await eventually { exporter.batches.count == 1 }
    let isDone = Lock(false)
    processor.shutdown(by: .now()) { _ in isDone.withLock { $0 = true } }
    try await eventually { isDone.withLock { $0 } }
    processor.abandon()
    #expect(reported.withLock { $0 } == 0)
    try await exporter.complete()
  }

  /// Another signal can still be on its way when this one is done, and the call lasts until then.
  @Test func aWindowHearsOfFailuresUntilItCloses() async throws {
    let exporter = ManualExporter()
    let processor = processor(exporter, batch: 1)
    let (window, isDone) = (FailureWindow(), Lock(false))
    processor.flush(by: .now() + 600, window) { isDone.withLock { $0 = true } }
    #expect(isDone.withLock { $0 }, "nothing was waiting")
    let token = try #require(token)
    processor.add(1, token)
    try await exporter.complete(.failure(Failed(number: 1)))
    try await eventually { window.failures.errors.count == 1 }
    window.close()
    processor.add(2, token)
    try await exporter.complete(.failure(Failed(number: 2)))
    processor.queue.sync {}
    #expect(window.failures.errors.compactMap { ($0 as? Failed)?.number } == [1])
  }

  @Test func theExporterHearsOfAClosedGate() {
    let exporter = ManualExporter()
    processor(exporter).discard()
    #expect(exporter.discards == 1)
  }

  /// Many batches can fail in one way.
  @Test func aFlushReportsEachFailureOnce() {
    var failures = ExportFailures()
    #expect(failures.isEmpty)
    for number in [1, 1, 2, 3, 4, 5, 6] { failures.add(Failed(number: number)) }
    #expect(failures.errors.compactMap { ($0 as? Failed)?.number } == [1, 2, 3, 4, 5] && failures.otherCount == 2)
    #expect(failures.summary.count == 6 && failures.summary.last as? Telemetry.ExportError == .others(count: 2))
  }

  /// The processor and the exporter each see that time runs out.
  @Test func aTimeoutCountsOnce() {
    let (plain, known) = (Telemetry.ExportError.timedOut(reason: ""), Telemetry.ExportError.timedOut(reason: "busy"))
    for errors in [[plain, known], [known, plain], [plain, known, plain]] {
      var failures = ExportFailures()
      for error in errors { failures.add(error, export: 7) }
      failures.addTimeout()
      #expect(failures.errors as? [Telemetry.ExportError] == [known] && failures.otherCount == 0)
    }
    // Each export that runs out of time counts.
    var failures = ExportFailures()
    for export in 0..<3 { failures.add(plain, export: export) }
    #expect(failures.errors.count == 1 && failures.otherCount == 2)
    // Also when only the number of the others has it.
    for reasons in [["busy", "busy", "busy"], ["busy", "busy", ""], ["busy", "", "busy"]] {
      var failures = ExportFailures()
      for (export, reason) in zip([1, 2, 2], reasons) {
        failures.add(Telemetry.ExportError.timedOut(reason: reason), export: export)
      }
      #expect(failures.errors as? [Telemetry.ExportError] == [known] && failures.otherCount == 1, "\(reasons)")
    }
    // The second export is only a number until a clock knows more, and then nothing changes it.
    failures = ExportFailures()
    for (export, error) in [(1, plain), (2, plain), (2, known), (2, .timedOut(reason: "late"))] {
      failures.add(error, export: export)
    }
    #expect(failures.errors as? [Telemetry.ExportError] == [plain, known] && failures.otherCount == 0)
  }

  @Test func reportsWhatDidNotFitOnce() async throws {
    let exporter = ManualExporter()
    let reported = Lock<[Telemetry.ExportError]>([])
    let processor = processor(exporter, size: 2) { error in
      if let error = error as? Telemetry.ExportError { reported.withLock { $0.append(error) } }
    }
    let token = try #require(token)
    processor.queue.sync { for item in 1...5 { processor.add(item, token) } }
    try await exporter.complete()
    try await eventually { reported.withLock { $0 } == [.queueFull(count: 3)] }
    for item in 6...7 { processor.add(item, token) }
    try await exporter.complete()
    processor.queue.sync {}
    #expect(reported.withLock { $0.count } == 1)
  }

  @Test func readsItsVariables() {
    #expect(BatchProcessor<Int>.Limits().delay == .seconds(5))
    #expect(BatchProcessor<Int>.Limits(prefix: "BLRP").delay == .seconds(1), "log records go out sooner")
    let limits = BatchProcessor<Int>.Limits(
      [
        "OTEL_BLRP_MAX_QUEUE_SIZE": "100", "OTEL_BLRP_SCHEDULE_DELAY": "250", "OTEL_BLRP_MAX_EXPORT_BATCH_SIZE": "-1",
        "OTEL_BSP_MAX_QUEUE_SIZE": "7",
      ], prefix: "BLRP")
    #expect(limits.queueSize == 100 && limits.batchSize == 100 && limits.delay == .milliseconds(250))
  }

  /// Nobody tells this processor that the gate of another handle has closed.
  @Test func whatLostItsGrantMakesRoomForMany() async throws {
    let (exporter, gate) = (ManualExporter(), RecordingGate.closed())
    let processor = processor(exporter, size: 2, batch: 1)
    let own = try #require(token)
    gate.open()
    let other = try #require(gate.token)
    processor.add(0, own)
    try await eventually { exporter.batches == [[0]] }
    processor.add([.init(item: 1, token: other), .init(item: 2, token: other)])
    gate.close()
    processor.add([.init(item: 3, token: own), .init(item: 4, token: own)])
    #expect(processor.droppedCount == 0)
    for _ in 0..<3 { try await exporter.complete() }
    #expect(exporter.batches == [[0], [3], [4]])
  }

  /// Nothing is left to export, so no export says it.
  @Test(arguments: [true, false]) func aFullQueueIsReportedWithoutAnExport(_ shutsDown: Bool) async throws {
    let (exporter, reported) = (ManualExporter(), Lock<[Telemetry.ExportError]>([]))
    let processor = processor(exporter, size: 2, batch: 4) { error in
      reported.withLock { $0 += [error as? Telemetry.ExportError].compactMap { $0 } }
    }
    let gate = RecordingGate.closed()
    gate.open()
    let token = try #require(gate.token)
    for number in 0..<3 { processor.add(number, token) }
    gate.close()
    let isDone = Lock(false)
    let done: @Sendable (ExportFailures) -> Void = { failures in isDone.withLock { $0 = failures.isEmpty } }
    // The processor may not have looked at its queue yet, so the flush sees the items.
    processor.discard()
    if shutsDown {
      processor.shutdown(by: .now() + 600, completion: done)
    } else {
      processor.flush(by: .now() + 600, completion: done)
    }
    try await eventually { isDone.withLock { $0 } }
    #expect(reported.withLock { $0 } == [.queueFull(count: 1)] && exporter.batches.isEmpty)
  }

  /// The queue of the processor can be late, so the end of a shutdown can come before an export that is due.
  @Test(arguments: [true, false]) func startsNoExportAfterTheEnd(_ isOverAtOnce: Bool) async throws {
    let (exporter, reported) = (ManualExporter(), Lock<[Telemetry.ExportError]>([]))
    let processor = processor(exporter, size: 9, batch: 4) { error in
      reported.withLock { $0 += [error as? Telemetry.ExportError].compactMap { $0 } }
    }
    let goesOn = DispatchSemaphore(value: 0)
    processor.queue.async { goesOn.wait() }
    processor.add(1, try #require(token))
    let failures = Lock<ExportFailures?>(nil)
    let window = FailureWindow()
    let end = DispatchTime.now() + (isOverAtOnce ? 0 : 0.3)
    processor.shutdown(by: end, latest: end + 600, window) { failures.withLock { $0 = window.failures } }
    #expect(exporter.end == end)
    if isOverAtOnce {
      #expect(failures.withLock { $0?.errors.count } == 1, "it waits for nothing")
    } else {
      try await Task.sleep(nanoseconds: 400_000_000)
    }
    goesOn.signal()
    try await eventually { failures.withLock { $0 != nil } }
    #expect(failures.withLock { $0?.errors as? [Telemetry.ExportError] } == [.timedOut(reason: "")])
    processor.queue.sync {}
    #expect(exporter.batches.isEmpty && reported.withLock { $0 } == [.timedOut(reason: "")])
  }

  /// Otherwise the exporter would give the first request more time than there is. The export can be due before.
  @Test(arguments: [1, 512]) func theExporterKnowsTheEndBeforeItGetsABatch(_ size: Int) async throws {
    final class Exporter: TelemetryExporter {
      let calls = Lock<[String]>([])
      let goesOn = Lock<DispatchSemaphore?>(nil)
      func export(_ batch: [Recorded<Int>], completion: @escaping @Sendable (Result<Void, any Error>) -> Void) {
        calls.withLock { $0.append("export") }
        completion(.success(()))
      }
      func discard() {}
      func stop(by deadline: DispatchTime, latest: DispatchTime) {
        // What is due comes to the queue now.
        goesOn.withLock { $0 }?.signal()
        usleep(20_000)
        calls.withLock { $0.append("stop") }
      }
      func abandon() {}
      let problem = ""
    }
    let exporter = Exporter()
    var limits = BatchProcessor<Int>.Limits()
    limits.batchSize = size
    let processor = BatchProcessor<Int>(exporter, limits) { _ in }
    let goesOn = DispatchSemaphore(value: 0)
    processor.queue.async { goesOn.wait() }
    processor.add(1, try #require(token))
    exporter.goesOn.withLock { $0 = goesOn }
    let isDone = Lock(false)
    processor.shutdown(by: .now() + 600) { _ in isDone.withLock { $0 = true } }
    try await eventually { isDone.withLock { $0 } }
    #expect(exporter.calls.withLock { $0 } == ["stop", "export"])
  }

  @Test func aTimeoutThatOnlyCountsIsStillOne() {
    var failures = ExportFailures()
    for number in 1...5 { failures.add(Failed(number: number)) }
    failures.add(Telemetry.ExportError.timedOut(reason: "busy"), export: 1)
    failures.addTimeout()
    #expect(failures.otherCount == 1)
    failures.add(Telemetry.ExportError.timedOut(reason: "busy"), export: 2)
    #expect(failures.otherCount == 2, "another export")
  }
}
