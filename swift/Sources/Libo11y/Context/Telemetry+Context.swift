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
  public func withPropagation<Result>(_ propagation: Propagation, _ body: () throws -> Result) rethrows -> Result {
    try carrier.withStorage(storage { $0.adopt(propagation) }, body)
  }

  /// Runs `body` as part of work that another service started, usually with what ``extract(_:)`` returned.
  /// The next span continues its trace.
  public nonisolated(nonsending) func withPropagation<Result>(
    _ propagation: Propagation, _ body: nonisolated(nonsending) () async throws -> Result
  ) async rethrows -> Result {
    try await carrier.withStorage(storage { $0.adopt(propagation) }, body)
  }

  /// Runs `body` with this baggage in place of the current one.
  public func withBaggage<Result>(_ baggage: Baggage, _ body: () throws -> Result) rethrows -> Result {
    try carrier.withStorage(storage { $0.baggage = baggage }, body)
  }

  /// Runs `body` with this baggage in place of the current one.
  public nonisolated(nonsending) func withBaggage<Result>(
    _ baggage: Baggage, _ body: nonisolated(nonsending) () async throws -> Result
  ) async rethrows -> Result {
    try await carrier.withStorage(storage { $0.baggage = baggage }, body)
  }

  /// Returns `body` with the current span and baggage bound to it.
  ///
  /// A `Task` takes them along by itself. A dispatch queue, a thread and a completion handler do not:
  ///
  /// ```swift
  /// queue.async(execute: telemetry.wrap { save(order) })
  /// ```
  public func wrap<each Argument, Result>(
    _ body: @escaping @Sendable (repeat each Argument) -> Result
  ) -> @Sendable (repeat each Argument) -> Result {
    let (carrier, storage) = (carrier, carrier.storage)
    return { (argument: repeat each Argument) in
      carrier.withStorage(storage) { body(repeat each argument) }
    }
  }

  /// Calls `set` with the name and the value of each header that continues this work in another service.
  public func inject(_ set: (_ field: String, _ value: String) -> Void) {
    propagators.inject(propagation, set: set)
  }

  /// Reads what a request carries. `get` returns every value of a header, whatever the case of its name.
  public func extract(_ get: (_ field: String) -> [String]) -> Propagation {
    var propagation = Propagation()
    propagators.extract(get, into: &propagation)
    return propagation
  }

  var currentContext: Context? { carrier.storage[ObjectIdentifier(self)] }

  /// The current contexts with a change to this handle's. While the gate is closed, this handle has none.
  func storage(_ change: (inout Context) -> Void) -> ContextStorage {
    var storage = carrier.storage
    let handle = ObjectIdentifier(self)
    // A context can only outlive its token's gate as an empty one.
    guard var context = storage[handle] ?? gate.token.map({ Context(token: $0) }) else {
      storage[handle] = nil
      return storage
    }
    change(&context)
    storage[handle] = context
    return storage
  }
}

extension Context {
  fileprivate mutating func adopt(_ propagation: Telemetry.Propagation) {
    spanContext = propagation.spanContext
    span = nil
    baggage = propagation.baggage
  }
}
