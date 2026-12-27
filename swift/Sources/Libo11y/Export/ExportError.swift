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
      case .others(let count): "\(count) more failed exports"
      }
    }
  }
}
