import Foundation
import Libo11y

/// A framework-independent adapter. The caller controls the transport and redirects.
public struct HTTPClient: Sendable {
  let telemetry: Telemetry
  private let propagate: (@Sendable (URL) -> Bool)?
  private let ignore: @Sendable (URL) -> Bool
  private let allowedQueryParameters: Set<String>?

  /// A server propagates to all destinations by default and records the query with signed URL credentials masked.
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
    let operation: Operation
    if !captured.isActive || captured.withContext({ ignore(url) }) {
      operation = Operation(telemetry, ignoring: captured)
    } else {
      var attributes: [String: AttributeValue] = [:]
      if captured.isActive, var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) {
        parts.user = nil
        parts.password = nil
        parts.fragment = nil
        Self.cleanQuery(&parts, allowing: allowedQueryParameters ?? (captured.requiresConsent ? [] : nil))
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
    return Scope(
      client: self, operation: operation, clean: clean, initial: initial, destination: initial == clean ? nil : url)
  }

  /// Match decoded parameter names, keeping the original spelling and order of everything else.
  private static func cleanQuery(_ parts: inout URLComponents, allowing allowed: Set<String>?) {
    guard let query = parts.percentEncodedQuery else { return }
    let kept = query.split(separator: "&", omittingEmptySubsequences: false).compactMap { item -> String? in
      let key = item.prefix { $0 != "=" }
      guard let name = key.removingPercentEncoding, allowed?.contains(name) != false else { return nil }
      switch name {
      case "AWSAccessKeyId", "Signature", "sig", "X-Goog-Signature", "X-Amz-Signature": return key + "=REDACTED"
      default: return String(item)
      }
    }
    parts.percentEncodedQuery = kept.isEmpty ? nil : kept.joined(separator: "&")
  }

  private func inject(_ operation: Operation, _ url: URL, _ clean: [String: String]) -> [String: String] {
    guard operation.isActive else { return clean }
    return operation.context.withContext {
      guard propagate?(url) ?? !operation.context.requiresConsent, operation.isActive else { return clean }
      var headers = clean
      telemetry.inject { headers[$0] = $1 }
      return operation.isActive ? headers : clean
    }
  }

  public struct Scope: Sendable {
    fileprivate let client: HTTPClient
    fileprivate let operation: Operation
    fileprivate let clean: [String: String]
    fileprivate let initial: [String: String]
    fileprivate let destination: URL?

    public var headers: [String: String] { prepareHeaders()() }

    /// A foreign grant may have ended independently of the trace. Recompute the fields
    /// before taking the session lock, then check permission under it without calling user code.
    func prepareHeaders() -> () -> [String: String] {
      guard let destination, operation.isActive else { return { clean } }
      let retired = operation.context.hasRetiredBaggage
      let fields = retired ? redirect(to: destination, headers: clean) : initial
      return { operation.isActive && operation.context.hasRetiredBaggage == retired ? fields : clean }
    }

    /// Call after the application's redirect callback has chosen the final destination.
    public func redirect(to url: URL, headers: [String: String]) -> [String: String] {
      let clean = client.telemetry.removingPropagation(headers)
      guard operation.isActive, !operation.context.withContext({ client.ignore(url) }) else {
        return clean
      }
      return client.inject(operation, url, clean)
    }

    public func withContext<Result>(_ body: () throws -> Result) rethrows -> Result {
      try operation.context.withContext(body)
    }

    public nonisolated(nonsending) func withContext<Result>(
      _ body: nonisolated(nonsending) () async throws -> Result
    ) async rethrows -> Result {
      try await operation.context.withContext(body)
    }

    /// Call exactly once on completion or cancellation. Duplicate completions are ignored.
    public func end(status: Int? = nil, error: (any Error)? = nil) {
      operation.end(status: status, error: error)
    }
  }
}
