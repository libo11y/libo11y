import Dispatch

/// Calls the error handler of the application for what goes wrong in an export, one error after another and on a
/// queue of its own. So a handler that takes its time holds up no export and no caller, and may flush.
final class ExportErrorReporter: Sendable {
  /// More errors than this do not wait for a handler that never returns.
  private static let limit = 100

  private let handler: @Sendable (any Error) -> Void
  private let waiting = Lock(0)
  private let queue = DispatchQueue(label: "ing.o11y.libo11y.errors", qos: .utility)

  private static let key = DispatchSpecificKey<ObjectIdentifier>()

  init(_ handler: @escaping @Sendable (any Error) -> Void) {
    self.handler = handler
    queue.setSpecific(key: Self.key, value: ObjectIdentifier(self))
  }

  /// Whether this thread runs the handler now.
  var isCallingHandler: Bool { DispatchQueue.getSpecific(key: Self.key) == ObjectIdentifier(self) }

  func report(_ error: any Error) {
    let hasRoom = waiting.withLock { count in
      guard count < Self.limit else { return false }
      count += 1
      return true
    }
    guard hasRoom else { return }
    queue.async { [self] in
      handler(error)
      waiting.withLock { $0 -= 1 }
    }
  }

  /// Waits until the handler has had every error from before this call, or until `deadline`.
  func drain(by deadline: DispatchTime) {
    let isDone = DispatchSemaphore(value: 0)
    queue.async { isDone.signal() }
    _ = isDone.wait(timeout: deadline)
  }
}

extension Telemetry {
  /// Why telemetry did not reach the collector.
  @nonexhaustive
  public enum ExportError: Error, Sendable, Equatable, CustomStringConvertible {
    /// The collector refused it with this HTTP status. `message` is what it said, cut to 256 characters.
    case rejected(status: Int, message: String)
    /// The collector took a request but not everything in it.
    case partiallyRejected(count: Int, message: String)
    /// There was no answer. `reason` is what the last try ran into.
    case unreachable(reason: String)
    /// Time ran out. `reason` is what the last try ran into, when there was one.
    case timedOut(reason: String)
    /// This many items did not fit in the queue since the last report.
    case queueFull(count: Int)
    /// The handle was released without a shutdown, with this many items that were not sent.
    case abandoned(count: Int)
    /// This many more exports failed.
    case others(count: Int)

    public var description: String {
      switch self {
      case .rejected(let status, let message):
        "the collector answered \(status)" + (message.isEmpty ? "" : ": \(message)")
      case .partiallyRejected(let count, let message):
        (count > 0 ? "the collector rejected \(count) items" : "the collector warns")
          + (message.isEmpty ? "" : ": \(message)")
      case .unreachable(let reason): "cannot reach the collector: \(reason)"
      case .timedOut(let reason): "timed out" + (reason.isEmpty ? "" : ": \(reason)")
      case .queueFull(let count): "\(count) items did not fit in the queue"
      case .abandoned(let count): "the handle was released without a shutdown, and \(count) items are lost"
      case .others(let count): "\(count) more failed exports"
      }
    }
  }
}
