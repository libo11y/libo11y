extension Telemetry {
  /// A request may finish on another task. Capture only this handle, before invoking
  /// application filters or propagators, and never move the work into a later grant.
  package struct RequestContext: Sendable {
    private let telemetry: Telemetry
    private var context: Context

    package init(_ telemetry: Telemetry) {
      self.telemetry = telemetry
      let storage = telemetry.carrier.storage
      context = storage[telemetry.id] ?? Context(token: telemetry.newToken(storage) ?? .unavailable)
      context.isBound = true
    }

    package var requiresConsent: Bool { context.token.canRetire }
    package var hasRetiredBaggage: Bool { context.baggage.provenance.isRetired }
    package var isActive: Bool {
      telemetry.isRunning && !context.token.isRetired && context.spanContext?.provenance.isRetired != true
    }

    package var traceparent: String? {
      guard isActive, let span = context.spanContext else { return nil }
      return TraceContextPropagator.traceparent(of: span)
    }

    package mutating func start(
      _ name: String, kind: Span.Kind, incoming: Propagation? = nil, publicEndpoint: Bool = false,
      canonicalLine: Bool = false, attributes: [String: AttributeValue]
    ) -> Span? {
      guard isActive else { return nil }
      if let incoming { context.adopt(incoming) }
      if canonicalLine { context.record = Record(telemetry, context.token) }
      let links = publicEndpoint ? incoming?.spanContext.map { [Span.Link(to: $0)] } ?? [] : []
      let span = withContext {
        telemetry.startSpan(
          name, kind: kind, parent: publicEndpoint ? .none : .current, attributes: attributes, links: links)
      }
      context.activate(span)
      return span
    }

    private var storage: ContextStorage { telemetry.carrier.storage.with(context, for: telemetry.id) }

    package func withContext<Result>(_ body: () throws -> Result) rethrows -> Result {
      try telemetry.carrier.withStorage(storage, body)
    }

    package nonisolated(nonsending) func withContext<Result>(
      _ body: nonisolated(nonsending) () async throws -> Result
    ) async rethrows -> Result {
      try await telemetry.carrier.withStorage(storage, body)
    }
  }
}
