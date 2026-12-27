/// The identity of a handle. A stored context keeps it alive, so no later handle can be taken for one that
/// is gone.
package final class HandleID: Sendable {
  package init() {}
}

/// What one handle knows about the work that is running now.
struct Context: Sendable {
  /// The permission this context was made with. When it is retired, the context counts as empty.
  let token: RecordingToken
  /// The parent of the next span, and what log records name.
  var spanContext: Telemetry.SpanContext?
  /// The active span, when this process started it.
  var span: Telemetry.Span?
  var baggage = Telemetry.Baggage()
  var record: Telemetry.Record?
  /// Whether log records pass every level.
  var forcesLogs = false
}

/// The contexts of every handle, which travel together. A span of one handle inside a span of another
/// hides neither.
package struct ContextStorage: Sendable {
  /// One context for each handle. A process rarely has more than one handle.
  private var contexts: [(handle: HandleID, context: Context)] = []

  package init() {}

  /// The context of a handle, or nil when it has none or its token is retired.
  subscript(handle: HandleID) -> Context? {
    get {
      guard let context = contexts.first(where: { $0.handle === handle })?.context, !context.token.isRetired else {
        return nil
      }
      return context
    }
    set {
      contexts.removeAll { $0.handle === handle }
      if let newValue { contexts.append((handle, newValue)) }
    }
  }

  /// A copy in which `handle` has this context, and every other handle has its own.
  func with(_ context: Context?, for handle: HandleID) -> Self {
    var copy = self
    copy[handle] = context
    return copy
  }
}

/// Where a handle keeps its context while work runs. The bridge for swift-distributed-tracing keeps it
/// inside that library's own value, so both read and bind one.
package protocol ContextCarrier: Sendable {
  var storage: ContextStorage { get }

  func withStorage<Result>(_ storage: ContextStorage, _ body: () throws -> Result) rethrows -> Result

  nonisolated(nonsending) func withStorage<Result>(
    _ storage: ContextStorage, _ body: nonisolated(nonsending) () async throws -> Result
  ) async rethrows -> Result
}

struct TaskLocalCarrier: ContextCarrier {
  @TaskLocal private static var current = ContextStorage()

  var storage: ContextStorage { Self.current }

  func withStorage<Result>(_ storage: ContextStorage, _ body: () throws -> Result) rethrows -> Result {
    try Self.$current.withValue(storage, operation: body)
  }

  nonisolated(nonsending) func withStorage<Result>(
    _ storage: ContextStorage, _ body: nonisolated(nonsending) () async throws -> Result
  ) async rethrows -> Result {
    try await Self.$current.withValue(storage, operation: body)
  }
}
