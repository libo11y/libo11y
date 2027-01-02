import Foundation
import Libo11y

/// A framework-independent adapter. The caller controls the transport and redirects.
public struct HTTPClient: Sendable {
  let telemetry: Telemetry
  private let propagate: (@Sendable (URL) -> Bool)?
  private let ignore: @Sendable (URL) -> Bool
  private let allowedQueryParameters: Set<String>?

  /// A server propagates to all destinations by default and records the query.
  /// A consent-controlled handle defaults to no destinations and no query parameters.
  /// The ignore predicate excludes a request from both tracing and propagation.
  public init(
    _ telemetry: Telemetry, propagate: (@Sendable (URL) -> Bool)? = nil,
    ignore: @escaping @Sendable (URL) -> Bool = { _ in false }, allowedQueryParameters: Set<String>? = nil
  ) {
    self.telemetry = telemetry
    self.propagate = propagate
    self.ignore = ignore
    self.allowedQueryParameters = allowedQueryParameters
  }

  /// Use the returned scope's headers on the first hop, then redirect for every subsequent hop.
  public func begin(method: String, url: URL, headers: [String: String] = [:]) -> Scope {
    let captured = Telemetry.RequestContext(telemetry)
    let clean = telemetry.removingPropagation(headers)
    let operation: Operation?
    if captured.isActive && ignore(url) {
      operation = nil
    } else {
      var attributes: [String: AttributeValue] = [:]
      if captured.isActive, var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) {
        parts.user = nil
        parts.password = nil
        parts.fragment = nil
        if let allowed = allowedQueryParameters ?? (captured.requiresConsent ? [] : nil) {
          let kept = parts.queryItems?.filter { allowed.contains($0.name) } ?? []
          parts.queryItems = kept.isEmpty ? nil : kept
        }
        if let value = parts.string { attributes["url.full"] = .string(value) }
        if let host = parts.host { attributes["server.address"] = .string(host) }
        let scheme = parts.scheme?.lowercased()
        if let scheme { attributes["url.scheme"] = .string(scheme) }
        let standard = scheme == "https" ? 443 : (scheme == "http" ? 80 : nil)
        if let port = parts.port ?? standard { attributes["server.port"] = .int(port) }
      }
      operation = Operation(telemetry, captured, Method(method), attributes: attributes)
    }
    let initial = inject(operation, url, clean)
    return Scope(client: self, operation: operation, clean: clean, initial: initial)
  }

  private func inject(_ operation: Operation?, _ url: URL, _ clean: [String: String]) -> [String: String] {
    guard let operation, operation.isActive,
      propagate?(url) ?? !operation.context.requiresConsent, operation.isActive
    else { return clean }
    var headers = clean
    operation.context.withContext { telemetry.inject { headers[$0] = $1 } }
    return operation.isActive ? headers : clean
  }

  public struct Scope: Sendable {
    fileprivate let client: HTTPClient
    fileprivate let operation: Operation?
    fileprivate let clean: [String: String]
    fileprivate let initial: [String: String]

    public var headers: [String: String] {
      guard let operation, operation.isActive, !operation.context.hasRetiredBaggage else { return clean }
      return initial
    }

    /// Call after the application's redirect callback has chosen the final destination.
    public func redirect(to url: URL, headers: [String: String]) -> [String: String] {
      let clean = client.telemetry.removingPropagation(headers)
      guard operation?.isActive == true, !client.ignore(url) else { return clean }
      return client.inject(operation, url, clean)
    }

    public func withContext<Result>(_ body: () throws -> Result) rethrows -> Result {
      guard let operation else { return try body() }
      return try operation.context.withContext(body)
    }

    public nonisolated(nonsending) func withContext<Result>(
      _ body: nonisolated(nonsending) () async throws -> Result
    ) async rethrows -> Result {
      guard let operation else { return try await body() }
      return try await operation.context.withContext(body)
    }

    /// Call exactly once on completion or cancellation. Duplicate completions are ignored.
    public func end(status: Int? = nil, error: (any Error)? = nil) {
      operation?.end(status: status, error: error)
    }
  }
}
