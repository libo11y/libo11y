#if os(macOS) || os(Linux)
  import CLibo11ySignal
  import Dispatch
  import Foundation

  extension Telemetry {
    /// Waits for one of `signals`, or for the end of the task, and then shuts down. Without a list it waits for
    /// `SIGINT` and `SIGTERM`.
    ///
    /// ```swift
    /// async let server: Void = server.run()
    /// await telemetry.shutdownOnSignals()
    /// ```
    ///
    /// From the first signal on, all of them do again what they did before. So a second one ends a program that has
    /// no handler of its own at once.
    @discardableResult
    public func shutdownOnSignals(
      _ signals: [Int32] = [SIGINT, SIGTERM], timeout: Duration = .seconds(5)
    ) async -> ExportReport {
      let wait = SignalWait(signals)
      await withTaskCancellationHandler {
        await withCheckedContinuation { wait.start($0) }
      } onCancel: {
        wait.end()
      }
      return await shutdown(timeout: timeout)
    }
  }

  /// Waits for the first of several signals.
  private final class SignalWait: Sendable {
    private enum State {
      case new
      case waiting(CheckedContinuation<Void, Never>)
      case ended
    }

    private let signals: Set<Int32>
    private let state = Lock(State.new)

    init(_ signals: [Int32]) { self.signals = Set(signals) }

    func start(_ continuation: CheckedContinuation<Void, Never>) {
      let isWaiting = state.withLock { state in
        guard case .new = state else { return false }
        state = .waiting(continuation)
        return true
      }
      guard isWaiting else { return continuation.resume() }
      for signal in signals { CaughtSignals.add(self, for: signal) }
      // It can have ended meanwhile, before there was anything to remove.
      if case .ended = state.withLock({ $0 }) { removeSignals() }
    }

    func end() {
      let continuation: CheckedContinuation<Void, Never>? = state.withLock { state in
        defer { state = .ended }
        if case .waiting(let continuation) = state { return continuation }
        return nil
      }
      removeSignals()
      continuation?.resume()
    }

    private func removeSignals() { for signal in signals { CaughtSignals.remove(self, for: signal) } }
  }

  /// The signals of this process that somebody waits for.
  ///
  /// The handler of the signal starts everything. A signal source of Dispatch hears of a signal before a thread
  /// has taken it, and that signal would end the process as soon as it does again what it did before.
  private enum CaughtSignals {
    private struct Caught {
      /// What the signal did before.
      var before: sigaction
      var waits: [SignalWait]
    }

    private static let caught = Lock<[Int32: Caught]>([:])

    /// Whether caught signals are read, which starts with the first question.
    private static let isListening: Bool = {
      let pipe = libo11y_signal_pipe()
      guard pipe >= 0 else { return false }
      let source = DispatchSource.makeReadSource(
        fileDescriptor: pipe, queue: DispatchQueue(label: "ing.o11y.libo11y.signals", qos: .userInitiated))
      source.setEventHandler {
        var number: UInt8 = 0
        while read(pipe, &number, 1) == 1 {
          for wait in caught.withLock({ $0[Int32(number)]?.waits ?? [] }) { wait.end() }
        }
        // The source reads for as long as the process runs, so it keeps itself.
        _ = source
      }
      source.resume()
      return true
    }()

    static func add(_ wait: SignalWait, for signal: Int32) {
      guard isListening else { return }
      caught.withLock { caught in
        if caught[signal] != nil {
          caught[signal]?.waits.append(wait)
          return
        }
        var before = sigaction()
        if libo11y_signal_catch(signal, &before) { caught[signal] = Caught(before: before, waits: [wait]) }
      }
    }

    /// The signal does again what it did before when nobody else waits for it.
    static func remove(_ wait: SignalWait, for signal: Int32) {
      caught.withLock { caught in
        caught[signal]?.waits.removeAll { $0 === wait }
        guard var found = caught[signal], found.waits.isEmpty else { return }
        libo11y_signal_release(signal, &found.before)
        caught[signal] = nil
      }
    }
  }
#endif
