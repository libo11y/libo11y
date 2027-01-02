extension Telemetry {
  /// What a request to another service carries: the active span and the baggage.
  public var propagation: Propagation {
    let context = currentContext
    return Propagation(spanContext: context?.spanContext, baggage: context?.baggage ?? Baggage())
  }

  /// The baggage of the work that is running now.
  public var baggage: Baggage { currentContext?.baggage ?? Baggage() }

  /// Runs `body` as part of work that another service started, usually with what ``extract(_:)`` returned.
  /// The next span continues its trace.
  ///
  /// What the propagation does not have stays as it is, so a request without headers does not end the
  /// current trace. To start a new trace, give the span the parent `none`.
  public func withPropagation<Result>(_ propagation: Propagation, _ body: () throws -> Result) rethrows -> Result {
    try carrier.withStorage(storage { $0.adopt(propagation) }, body)
  }

  /// Runs `body` as part of work that another service started, usually with what ``extract(_:)`` returned.
  /// The next span continues its trace.
  ///
  /// What the propagation does not have stays as it is, so a request without headers does not end the
  /// current trace. To start a new trace, give the span the parent `none`.
  public nonisolated(nonsending) func withPropagation<Result>(
    _ propagation: Propagation, _ body: nonisolated(nonsending) () async throws -> Result
  ) async rethrows -> Result {
    try await carrier.withStorage(storage { $0.adopt(propagation) }, body)
  }

  /// Runs `body` with this baggage in place of the current one.
  public func withBaggage<Result>(_ baggage: Baggage, _ body: () throws -> Result) rethrows -> Result {
    try carrier.withStorage(storage { $0.adopt(baggage) }, body)
  }

  /// Runs `body` with this baggage in place of the current one.
  public nonisolated(nonsending) func withBaggage<Result>(
    _ baggage: Baggage, _ body: nonisolated(nonsending) () async throws -> Result
  ) async rethrows -> Result {
    try await carrier.withStorage(storage { $0.adopt(baggage) }, body)
  }

  /// Returns `body` with the current span and baggage of this handle bound to it.
  ///
  /// A `Task` takes them along by itself. A dispatch queue, a thread and a completion handler do not:
  ///
  /// ```swift
  /// queue.async(execute: telemetry.wrap { save(order) })
  /// ```
  public func wrap<each Argument, Output>(
    _ body: @escaping @Sendable (repeat each Argument) -> Output
  ) -> @Sendable (repeat each Argument) -> Output {
    let (carrier, id, context) = (carrier, id, carrier.storage.captured(for: id))
    return { (argument: repeat each Argument) in
      carrier.withStorage(carrier.storage.with(context, for: id)) { body(repeat each argument) }
    }
  }

  // One function with a typed `throws` would do, but Swift 6.2 crashes on a call to it.
  /// Returns a closure that throws what `body` throws, and otherwise does the same.
  public func wrap<each Argument, Output>(
    _ body: @escaping @Sendable (repeat each Argument) throws -> Output
  ) -> @Sendable (repeat each Argument) throws -> Output {
    let (carrier, id, context) = (carrier, id, carrier.storage.captured(for: id))
    return { (argument: repeat each Argument) in
      try carrier.withStorage(carrier.storage.with(context, for: id)) { try body(repeat each argument) }
    }
  }

  /// Calls `set` with the name and the value of each header that continues this work in another service.
  /// While nothing may be recorded there is none.
  public func inject(_ set: (_ field: String, _ value: String) -> Void) {
    let context = currentContext
    guard let token = context?.token ?? newToken(carrier.storage) else { return }
    let propagation = propagators.filter(
      .init(spanContext: context?.spanContext, baggage: context?.baggage ?? Baggage()))
    var headers: [(String, String)] = []
    propagators.inject(propagation) { headers.append(($0, $1)) }
    // The propagators can be code of the application, and take a while.
    for (field, value) in headers where !token.isRetired && !propagation.isRetired { set(field, value) }
  }

  /// Reads what a request carries. `get` returns every value of a header, whatever the case of its name.
  public func extract(_ get: (_ field: String) -> [String]) -> Propagation {
    var propagation = Propagation()
    propagators.extract(get, into: &propagation)
    return propagation
  }

  var currentContext: Context? { carrier.storage[id] }

  /// The permission for work that begins in `storage`, which has no context of this handle, or nil when it has none.
  func newToken(_ storage: ContextStorage) -> RecordingToken? { storage.isOver(id) ? nil : gate.token }

  /// The current contexts with a change to this handle's. While the gate is closed, this handle has none.
  func storage(_ change: (inout Context) -> Void) -> ContextStorage {
    var storage = carrier.storage
    guard var context = storage[id] ?? newToken(storage).map({ Context(token: $0) }) else {
      storage[id] = nil
      return storage
    }
    change(&context)
    storage[id] = context
    return storage
  }
}
