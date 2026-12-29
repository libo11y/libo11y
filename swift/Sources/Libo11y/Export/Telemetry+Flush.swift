import Dispatch
import Libo11yPolicy
import Libo11ySpec

extension Telemetry {
  /// What ``forceFlush(timeout:)`` or ``shutdown(timeout:)`` could not send, by signal.
  ///
  /// A list has the first five errors that differ, and then one that counts the others. It has each export that
  /// failed during the call, also one that something else started.
  public struct ExportReport: Sendable, CustomStringConvertible {
    public internal(set) var traces: [any Error] = []
    public internal(set) var metrics: [any Error] = []
    public internal(set) var logs: [any Error] = []

    /// Whether no export failed. What did not fit in the queue before is not here. The error handler hears of it.
    public var isComplete: Bool { traces.isEmpty && metrics.isEmpty && logs.isEmpty }

    public var description: String {
      let failed = [("traces", traces), ("metrics", metrics), ("logs", logs)].filter { !$0.1.isEmpty }
      if failed.isEmpty { return "no export failed" }
      return failed.map { "\($0): " + $1.map { String(describing: $0) }.joined(separator: ", ") }
        .joined(separator: "; ")
    }

    subscript(signal: Signal) -> [any Error] {
      get {
        switch signal {
        case .traces: traces
        case .metrics: metrics
        case .logs: logs
        }
      }
      set {
        switch signal {
        case .traces: traces = newValue
        case .metrics: metrics = newValue
        case .logs: logs = newValue
        }
      }
    }
  }

  /// Exports everything that was recorded before this call.
  ///
  /// It returns at the timeout at the latest, whatever is still on its way then. That goes on, and may still
  /// succeed. Cancelling the task does not end the call.
  @discardableResult
  public func forceFlush(timeout: Duration = .seconds(5)) async -> ExportReport {
    let deadline = DispatchTime(after: timeout)
    return await withCheckedContinuation { continuation in
      flush(by: deadline) { continuation.resume(returning: $0) }
    }
  }

  /// Exports what is left and stops the exporters. Call it before the program ends.
  ///
  /// It returns at the timeout at the latest, and gives up then what is not sent. Only the first call does the
  /// work. Another one waits for the same report until its own timeout. Loggers go on writing to the console and
  /// to the log sinks. Cancelling the task does not end the call.
  ///
  /// When a signal fails, those get the event `o11y.telemetry.dropped`.
  @discardableResult
  public func shutdown(timeout: Duration = .seconds(5)) async -> ExportReport {
    let deadline = DispatchTime(after: timeout)
    return await withCheckedContinuation { continuation in
      shutdown(by: deadline) { continuation.resume(returning: $0) }
    }
  }

  /// Does what ``forceFlush(timeout:)`` does and blocks this thread for that long, for a program that is not
  /// asynchronous.
  @available(*, noasync, message: "Use forceFlush(timeout:), which blocks no thread.")
  @discardableResult
  public func forceFlushAndWait(timeout: Duration = .seconds(5)) -> ExportReport {
    let deadline = DispatchTime(after: timeout)
    return wait(until: deadline) { flush(by: deadline, completion: $0) }
  }

  /// Does what ``shutdown(timeout:)`` does and blocks this thread for that long, for a program that is not
  /// asynchronous.
  @available(*, noasync, message: "Use shutdown(timeout:), which blocks no thread.")
  @discardableResult
  public func shutdownAndWait(timeout: Duration = .seconds(5)) -> ExportReport {
    let deadline = DispatchTime(after: timeout)
    let report = wait(until: deadline) { shutdown(by: deadline, completion: $0) }
    // On a very busy system this goes on before the report has come.
    Libo11y.release(self)
    return report
  }

  /// The signals that have a processor.
  private var signals: [Signal] {
    Signal.allCases.filter { signal in processors.contains { $0.signal == signal } }
  }

  private func wait(
    until deadline: DispatchTime, _ body: (@escaping @Sendable (ExportReport) -> Void) -> Void
  ) -> ExportReport {
    let (found, finished) = (Lock<ExportReport?>(nil), DispatchSemaphore(value: 0))
    body { report in
      found.withLock { $0 = report }
      finished.signal()
    }
    // The report comes at the deadline at the latest, unless the system has no thread left to bring it.
    _ = finished.wait(timeout: deadline + .milliseconds(100))
    return found.withLock { $0 } ?? ExportReport(unfinished: signals)
  }

  /// Calls `completion` once, by `deadline`.
  func flush(by deadline: DispatchTime, completion: @escaping @Sendable (ExportReport) -> Void) {
    let step = deadline.reserved(1)
    gather(until: deadline, completion) { processor, window, done in
      processor.flush(by: step, window, completion: done)
    }
  }

  /// Runs `start` for every processor and joins what they report until `end`. The processors get a deadline that is
  /// a little earlier, so one that runs out of time can still say what went wrong.
  @discardableResult
  private func gather(
    until end: DispatchTime, _ completion: @escaping @Sendable (ExportReport) -> Void,
    _ start: @escaping @Sendable (any FlushableProcessor, FailureWindow, @escaping @Sendable () -> Void) -> Void
  ) -> Gathering {
    let processors = processors
    let gathering = Gathering(processors.map(\.signal), completion)
    for (index, (_, processor)) in processors.enumerated() {
      let window = gathering.windows[index]
      if processor.isQuick {
        start(processor, window) { gathering.finish(index) }
      } else {
        processorQueues[index].async { start(processor, window) { gathering.finish(index) } }
      }
    }
    gathering.end(at: end)
    return gathering
  }
}

/// Collects what each processor reports, until all have or time runs out.
final class Gathering: Sendable {
  private struct State {
    /// The numbers of the processors that have not reported.
    var waiting: Set<Int>
    var completion: (@Sendable (Telemetry.ExportReport) -> Void)?
    var endTimer: (@Sendable () -> Void)?
    /// The report that the caller got. Nothing changes it.
    var final: Telemetry.ExportReport?
  }

  private let signals: [Signal]
  /// What fails in each processor until the last one has finished.
  let windows: [FailureWindow]
  private let state: Lock<State>

  /// `signals` has the signal of each processor.
  init(_ signals: [Signal], _ completion: @escaping @Sendable (Telemetry.ExportReport) -> Void) {
    self.signals = signals
    windows = signals.map { _ in FailureWindow() }
    state = Lock(State(waiting: Set(signals.indices), completion: completion))
  }

  func finish(_ number: Int) { complete { $0.waiting.remove(number) } }

  /// The report, or what is known until there is one.
  var partialReport: Telemetry.ExportReport {
    let (final, waiting) = state.withLock { ($0.final, $0.waiting) }
    return final ?? report(unfinished: waiting)
  }

  private func report(unfinished: Set<Int>) -> Telemetry.ExportReport {
    var report = Telemetry.ExportReport()
    for (index, signal) in signals.enumerated() {
      var failures = windows[index].failures
      if unfinished.contains(index) { failures.addTimeout() }
      report[signal] += failures.summary
    }
    return report
  }

  func end(at deadline: DispatchTime) {
    // This also completes a gathering of nothing.
    complete { _ in }
    if state.withLock({ $0.completion == nil }) { return }
    let endTimer = DispatchQueue.timers.async(atDeadline: deadline) { [self] in
      complete(isOver: true) { _ in }
    }
    let isWaiting = state.withLock { state in
      state.endTimer = endTimer
      return state.completion != nil
    }
    if !isWaiting { endTimer() }
  }

  private func complete(isOver: Bool = false, _ change: (inout State) -> Void) {
    let finished: (() -> Void)? = state.withLock { state in
      if state.final != nil { return nil }
      change(&state)
      guard state.waiting.isEmpty || isOver, let completion = state.completion.take() else { return nil }
      for window in windows { window.close() }
      let final = report(unfinished: state.waiting)
      state.final = final
      return { [endTimer = state.endTimer] in
        endTimer?()
        completion(final)
      }
    }
    finished?()
  }
}

extension Telemetry.ExportReport {
  init(unfinished signals: [Signal]) {
    for signal in signals { self[signal] = [Telemetry.ExportError.timedOut(reason: "")] }
  }
}

extension DispatchTime {
  /// The time after `duration`, which is now for a negative one and a year from now for a longer one.
  init(after duration: Duration) {
    let seconds = min(max(duration / .seconds(1), 0), 31_536_000)
    self = .now() + seconds
  }

  /// Earlier by `share` of the reserve, which is a tenth of the time until then and at most 100 ms.
  fileprivate func reserved(_ share: Double) -> DispatchTime {
    let now = DispatchTime.now().uptimeNanoseconds
    let left = uptimeNanoseconds > now ? uptimeNanoseconds - now : 0
    return DispatchTime(uptimeNanoseconds: uptimeNanoseconds - UInt64(Double(min(left / 10, 100_000_000)) * share))
  }
}

// MARK: Shutdown

/// How far the shutdown of a handle is.
enum Lifecycle {
  case running
  /// What to call with the report.
  case stopping(waiting: [@Sendable (Telemetry.ExportReport) -> Void])
  case stopped(Telemetry.ExportReport)
}

extension Telemetry {
  /// Calls `completion` once, by `deadline`.
  func shutdown(by deadline: DispatchTime, completion: @escaping @Sendable (ExportReport) -> Void) {
    // The error handler can call this. It cannot wait for itself.
    let isInHandler = exportErrors?.isCallingHandler == true
    /// What ends the timer, and whether the caller has gone on and needs none.
    let timer = Lock((end: (@Sendable () -> Void)?.none, isDone: false))
    let once = callingOnce { (report: ExportReport) in
      let end = timer.withLock { timer in
        timer.isDone = true
        return timer.end.take()
      }
      end?()
      // Whoever has waited for this may set libo11y up again.
      Libo11y.release(self)
      completion(report)
    }
    enum Step { case start, wait, done(ExportReport) }
    let step: Step = lifecycle.withLock { state in
      switch state {
      case .running:
        state = .stopping(waiting: [])
        return .start
      case .stopping(let waiting):
        state = .stopping(waiting: waiting + [once])
        return .wait
      case .stopped(let report): return .done(report)
      }
    }
    switch step {
    case .done(let report): return once(report)
    case .start: endExports(by: deadline, waitsForHandler: !isInHandler, once)
    case .wait: break
    }
    // The timer comes last, so it finds what the exports have said, also when there is no time at all.
    let end = DispatchQueue.timers.async(atDeadline: deadline) { [weak self, signals] in
      // A handle that is gone by then has reported.
      // A shorter timeout of a second caller must not end the first caller's collection.
      if case .start = step { self?.metrics.stopRecording() }
      let progress = self?.shutdownProgress.withLock { $0 }
      once(progress?.partialReport ?? ExportReport(unfinished: signals))
    }
    let isDone = timer.withLock { timer in
      timer.end = end
      return timer.isDone
    }
    if isDone { end() }
  }

  private func endExports(
    by deadline: DispatchTime, waitsForHandler: Bool, _ completion: @escaping @Sendable (ExportReport) -> Void
  ) {
    // A log sink may block, so what follows the exports has a queue of its own.
    let queue = DispatchQueue(label: "ing.o11y.libo11y.shutdown", qos: .userInitiated)
    // Each step ends a little before the one that waits for it, and what comes after the exports needs time too.
    let (step, latest) = (deadline.reserved(1), deadline.reserved(0.7))
    let progress = gather(
      until: deadline.reserved(0.5),
      { report in
        // Publish the cutoff before any caller sees the final report. Releasing a callback can itself
        // call shutdown, so it must wait until finishShutdown has published the report.
        self.metrics.stopRecording()
        queue.async {
          self.finishShutdown(report, by: deadline, waitsForHandler: waitsForHandler)
          completion(report)
        }
      }
    ) { processor, window, done in processor.shutdown(by: step, latest: latest, window, completion: done) }
    shutdownProgress.withLock { $0 = progress }
  }

  /// Does what comes after the last export, and returns by `deadline` unless a log sink blocks.
  private func finishShutdown(_ report: ExportReport, by deadline: DispatchTime, waitsForHandler: Bool) {
    let others = lifecycle.withLock { state -> [@Sendable (ExportReport) -> Void] in
      defer { state = .stopped(report) }
      if case .stopping(let waiting) = state { return waiting }
      return []
    }
    // They have what they wait for, and need no log sink.
    for completion in others { completion(report) }

    metrics.stop()
    let ending = DispatchGroup()
    for transport in transports {
      ending.enter()
      transport.stop(by: deadline) { [self] hasEnded in
        if !hasEnded {
          let report = exportErrors?.report ?? self.report
          report(ExportError.timedOut(reason: "the export thread is still running"))
        }
        ending.leave()
      }
    }
    if let token = gate.token {
      for signal in Signal.allCases {
        guard let error = report[signal].first else { continue }
        let name = Spec.Event.telemetryDropped
        let attributes: [String: AttributeValue] = [
          Spec.Attr.signal: .string(signal.rawValue), "error.type": .string(typeName(of: error)),
        ]
        log(.info, name, attributes, eventName: name, LogPermission(context: nil, token: token), isExported: false)
      }
    }
    if logs.sinks.contains(where: { $0 is ConsoleSink }) { ConsoleSink.drain(by: deadline) }
    _ = ending.wait(timeout: deadline)
    // A program often ends after this, and the handler may be what tells of a failure.
    if waitsForHandler { exportErrors?.drain(by: deadline) }
  }
}
