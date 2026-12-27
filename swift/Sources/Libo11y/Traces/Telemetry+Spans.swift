import Foundation
import Libo11yPolicy
import Libo11ySpec

extension Telemetry {
  /// Runs `body` in a new span, and ends the span when `body` returns.
  ///
  /// ```swift
  /// try await telemetry.withSpan("load cart", attributes: ["cart.size": 3]) { span in
  ///   try await store.load()
  /// }
  /// ```
  ///
  /// The span is active in `body`: spans that start there are its children, and log records name it. An
  /// error that `body` throws is recorded and gives the span an error status, except a `CancellationError`,
  /// which is only recorded.
  public func withSpan<Result>(
    _ name: String, kind: Span.Kind = .internal, parent: Span.Parent = .current,
    attributes: [String: AttributeValue] = [:], links: [SpanContext] = [], _ body: (Span) throws -> Result
  ) rethrows -> Result {
    let (span, storage) = begin(name, kind, parent, attributes, links)
    defer { span.end() }
    do {
      return try carrier.withStorage(storage) { try body(span) }
    } catch {
      span.fail(error)
      throw error
    }
  }

  /// Runs `body` in a new span, and ends the span when `body` returns. The span is active in `body` and in
  /// the tasks it starts, and `body` stays on the actor of the caller.
  ///
  /// An error that `body` throws is recorded and gives the span an error status, except a
  /// `CancellationError`, which is only recorded.
  public nonisolated(nonsending) func withSpan<Result>(
    _ name: String, kind: Span.Kind = .internal, parent: Span.Parent = .current,
    attributes: [String: AttributeValue] = [:], links: [SpanContext] = [],
    _ body: nonisolated(nonsending) (Span) async throws -> Result
  ) async rethrows -> Result {
    let (span, storage) = begin(name, kind, parent, attributes, links)
    defer { span.end() }
    do {
      return try await carrier.withStorage(storage) { try await body(span) }
    } catch {
      span.fail(error)
      throw error
    }
  }

  /// Starts a span that you end yourself, for work that ends in a callback. It is not active: no other span
  /// or log record finds it.
  public func startSpan(
    _ name: String, kind: Span.Kind = .internal, parent: Span.Parent = .current,
    attributes: [String: AttributeValue] = [:], links: [SpanContext] = [], at time: Date? = nil
  ) -> Span {
    startSpan(name, kind, parentContext(parent), attributes, links, currentContext?.token ?? gate.token, at: time)
  }

  /// The active span, or nil when this process has started none here.
  public var activeSpan: Span? { currentContext?.span }

  private func parentContext(_ parent: Span.Parent) -> SpanContext? {
    switch parent {
    case .current: currentContext?.spanContext
    case .none: nil
    case .context(let context): context
    }
  }

  private func begin(
    _ name: String, _ kind: Span.Kind, _ parent: Span.Parent, _ attributes: [String: AttributeValue],
    _ links: [SpanContext]
  ) -> (Span, ContextStorage) {
    // The span and the context get one token, also when the gate closes and opens between the two.
    let token = currentContext?.token ?? gate.token
    let span = startSpan(name, kind, parentContext(parent), attributes, links, token)
    var storage = carrier.storage
    let handle = ObjectIdentifier(self)
    var context = storage[handle] ?? token.map { Context(token: $0) }
    context?.span = span
    context?.spanContext = span.context
    storage[handle] = context
    return (span, storage)
  }

  private func startSpan(
    _ name: String, _ kind: Span.Kind, _ parent: SpanContext?, _ attributes: [String: AttributeValue],
    _ links: [SpanContext], _ token: RecordingToken?, at time: Date? = nil
  ) -> Span {
    guard let token else { return Span(context: nil) }
    // A service that is turned off passes the trace on without a span of its own.
    if isDisabled { return Span(context: parent) }

    let traceID = parent?.traceID ?? .random()
    let isSampled = sampler.samples(traceID, parent: parent)
    let flags = (parent?.flags ?? 0) & ~SpanContext.sampledFlag | (isSampled ? SpanContext.sampledFlag : 0)
    let context = SpanContext(
      traceID: traceID, spanID: .random(), flags: flags, traceState: parent?.traceState ?? TraceState())
    guard isSampled else { return Span(context: context) }

    var data = SpanData(
      context: context, parent: parent, kind: kind, startTime: time.map(nanoseconds) ?? Clock.now(), name: name)
    data.droppedAttributeCount = data.attributes.add(
      attributes, limit: spanLimits.attributeCount, valueLength: spanLimits.attributeValueLength)
    for link in links { data.addLink(link, [:], limits: spanLimits) }
    return Span(data, self, token)
  }

  /// Applies the policy to a span that has ended and hands it to the processors.
  func finish(_ data: inout SpanData, _ token: RecordingToken) {
    guard !token.isRetired else { return }
    var found = policy.apply(to: &data.attributes)
    for index in data.events.indices { found += policy.apply(to: &data.events[index].attributes) }
    for index in data.links.indices { found += policy.apply(to: &data.links[index].attributes) }
    violations.add(found, on: .traces)
    for processor in spanProcessors { processor.add(data, token) }
  }
}

extension Telemetry.Span {
  fileprivate func fail(_ error: any Error) {
    recordError(error)
    if !(error is CancellationError) { setStatus(.error()) }
  }
}
