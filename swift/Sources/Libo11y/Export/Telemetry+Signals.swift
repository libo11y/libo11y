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
    /// After the first signal they do again what they did before. The same signal does so at once, and the others a
    /// moment later. So a second one ends a program that has no handler of its own.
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
        // Under the lock, so none is caught after the end.
        for signal in signals { CaughtSignals.add(self, for: signal) }
        return true
      }
      if !isWaiting { continuation.resume() }
    }

    func end() {
      let continuation: CheckedContinuation<Void, Never>? = state.withLock { state in
        defer { state = .ended }
        if case .waiting(let continuation) = state { return continuation }
        return nil
      }
      for signal in signals { CaughtSignals.remove(self, for: signal) }
      continuation?.resume()
    }
  }

  /// The signals of this process that somebody waits for.
  ///
  /// The handler of the signal starts everything. A signal source of Dispatch hears of a signal before a thread
  /// has taken it, and that signal would end the process as soon as it does again what it did before.
  private enum CaughtSignals {
    /// Who waits for each signal.
    private static let waits = Lock<[Int32: [SignalWait]]>([:])

    /// Whether caught signals are read, which starts with the first question.
    private static let isListening: Bool = {
      let pipe = libo11y_signal_pipe()
      guard pipe >= 0 else { return false }
      let source = DispatchSource.makeReadSource(
        fileDescriptor: pipe, queue: DispatchQueue(label: "ing.o11y.libo11y.signals", qos: .userInitiated))
      source.setEventHandler {
        var number: UInt8 = 0
        while read(pipe, &number, 1) == 1 {
          let ended = waits.withLock { waits in
            // Somebody can have come since the signal, which had taken the handler away.
            _ = libo11y_signal_release(Int32(number))
            return waits.removeValue(forKey: Int32(number)) ?? []
          }
          for wait in ended { wait.end() }
        }
        // The source reads for as long as the process runs, so it keeps itself.
        _ = source
      }
      source.resume()
      return true
    }()

    static func add(_ wait: SignalWait, for signal: Int32) {
      guard isListening else { return }
      waits.withLock { if libo11y_signal_catch(signal) { $0[signal, default: []].append(wait) } }
    }

    /// The signal does again what it did before when nobody else waits for it.
    static func remove(_ wait: SignalWait, for signal: Int32) {
      waits.withLock { waits in
        guard var others = waits[signal] else { return }
        others.removeAll { $0 === wait }
        waits[signal] = others.isEmpty ? nil : others
        if others.isEmpty { _ = libo11y_signal_release(signal) }
      }
    }
  }
#endif
