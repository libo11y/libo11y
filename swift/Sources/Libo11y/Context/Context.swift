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
  private(set) var spanContext: Telemetry.SpanContext?
  /// The active span, when this process started it.
  private(set) var span: Telemetry.Span?
  private(set) var baggage = Telemetry.Baggage()
  var record: Telemetry.Record?
  /// Whether log records pass every level.
  var forcesLogs = false
  /// Whether the work stays with `token`, also when that has ended. Other work goes on under the next grant.
  var isBound = false

  init(token: RecordingToken) { self.token = token }

  mutating func activate(_ span: Telemetry.Span) {
    self.span = span
    spanContext = span.context
  }

  /// Takes values from the application, which can come from a header, from an earlier grant or from another
  /// handle. From here on they also depend on the permission of this context. A part that is missing, or
  /// that has lost its permission, changes nothing.
  mutating func adopt(_ propagation: Telemetry.Propagation) {
    if var adopted = propagation.spanContext, !adopted.provenance.isRetired {
      adopted.provenance.add(token)
      (spanContext, span) = (adopted, nil)
    }
    if !propagation.baggage.isEmpty, !propagation.baggage.provenance.isRetired { adopt(propagation.baggage) }
  }

  mutating func adopt(_ baggage: Telemetry.Baggage) {
    self.baggage = baggage
    self.baggage.provenance.add(token)
  }

  /// This context without what has lost its permission, or nil when its own has ended. A value of another
  /// handle can end before this context does.
  fileprivate var current: Context? {
    guard !token.isRetired else { return nil }
    var current = self
    if spanContext?.provenance.isRetired == true { (current.spanContext, current.span) = (nil, nil) }
    if baggage.provenance.isRetired { current.baggage = .init() }
    return current
  }
}

/// The contexts of every handle, which travel together. A span of one handle inside a span of another
/// hides neither.
package struct ContextStorage: Sendable {
  /// One context for each handle. A process rarely has more than one handle.
  private var contexts: [(handle: HandleID, context: Context)] = []

  package init() {}

  /// The context of a handle, or nil when it has none or its token is retired.
  subscript(handle: HandleID) -> Context? {
    get { contexts.first { $0.handle === handle }?.context.current }
    set {
      if newValue == nil, isOver(handle) { return }
      contexts.removeAll { $0.handle === handle }
      if let newValue { contexts.append((handle, newValue)) }
    }
  }

  /// Whether what runs here belongs to a permission of `handle` that has ended, and records nothing any more.
  func isOver(_ handle: HandleID) -> Bool {
    contexts.contains { $0.handle === handle && $0.context.isBound && $0.context.token.isRetired }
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
