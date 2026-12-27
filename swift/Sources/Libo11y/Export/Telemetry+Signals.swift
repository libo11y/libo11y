#if os(macOS) || os(Linux)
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
    /// The signals do what they did before from the first one on, so a second one ends a program that has no
    /// handler of its own at once.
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
    private struct State {
      var continuation: CheckedContinuation<Void, Never>?
      var sources: [any DispatchSourceSignal] = []
      var hasEnded = false
    }

    private let signals: Set<Int32>
    private let state = Lock(State())

    init(_ signals: [Int32]) { self.signals = Set(signals) }

    func start(_ continuation: CheckedContinuation<Void, Never>) {
      let queue = DispatchQueue(label: "ing.o11y.libo11y.signals")
      let hasEnded = state.withLock { state in
        if state.hasEnded { return true }
        state.continuation = continuation
        for signal in signals {
          Self.keepAlive(signal)
          let source = DispatchSource.makeSignalSource(signal: signal, queue: queue)
          source.setEventHandler { self.end() }
          source.resume()
          state.sources.append(source)
        }
        return false
      }
      if hasEnded { continuation.resume() }
    }

    func end() {
      let ended = state.withLock { state in
        state.hasEnded = true
        defer { (state.continuation, state.sources) = (nil, []) }
        return state
      }
      for source in ended.sources { source.cancel() }
      if !ended.sources.isEmpty { for signal in signals { Self.restore(signal) } }
      ended.continuation?.resume()
    }

    /// What each signal did before, and how many waits there are for it.
    private static let before = Lock<[Int32: (action: sigaction, count: Int)]>([:])

    /// Keeps `signal` from ending the process. A handler that does nothing does that, and unlike an ignored
    /// signal, a program that this one starts does not inherit it.
    private static func keepAlive(_ signal: Int32) {
      before.withLock { before in
        if let count = before[signal]?.count {
          before[signal]?.count = count + 1
          return
        }
        var (action, old) = (sigaction(), sigaction())
        #if canImport(Darwin)
          action.__sigaction_u.__sa_handler = { _ in }
        #else
          action.__sigaction_handler.sa_handler = { _ in }
        #endif
        action.sa_flags = Int32(SA_RESTART)
        if sigaction(signal, &action, &old) == 0 { before[signal] = (old, 1) }
      }
    }

    private static func restore(_ signal: Int32) {
      before.withLock { before in
        guard var (action, count) = before[signal] else { return }
        count -= 1
        before[signal]?.count = count
        if count == 0 {
          sigaction(signal, &action, nil)
          before[signal] = nil
        }
      }
    }
  }
#endif
