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
    let hop = allowedHop(url, in: captured)
    let operation: Operation
    if hop == nil {
      operation = Operation(telemetry, ignoring: captured)
    } else {
      var attributes: [String: AttributeValue] = [:]
      if captured.isActive, var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) {
        parts.user = nil
        parts.password = nil
        parts.fragment = nil
        Self.cleanQuery(&parts, allowing: allowedQueryParameters ?? (captured.requiresConsent ? [] : nil))
        if let value = parts.string { attributes["url.full"] = .string(value) }
        if let host = parts.host {
          let address = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
          attributes["server.address"] = .string(address)
        }
        let scheme = parts.scheme?.lowercased()
        if let scheme { attributes["url.scheme"] = .string(scheme) }
        let standard = scheme == "https" ? 443 : (scheme == "http" ? 80 : nil)
        if let port = parts.port ?? standard { attributes["server.port"] = .int(port) }
      }
      operation = Operation(telemetry, captured, Method(method), attributes: attributes)
    }
    return Scope(
      client: self, operation: operation, clean: clean, initial: hop.flatMap { inject(operation, $0, clean) },
      destination: url)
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

  private struct Hop {
    let url: URL
    let retiredBaggage: Bool
  }

  /// Check the exclusion before starting a span. Its decision and the propagation
  /// decision must apply to the same baggage, even if a callback withdraws it.
  private func allowedHop(_ url: URL, in context: Telemetry.RequestContext) -> Hop? {
    guard context.isActive else { return nil }
    return context.withContext {
      var retired = context.hasRetiredBaggage
      guard !ignore(url), context.isActive else { return nil }
      if !retired && context.hasRetiredBaggage {
        guard !ignore(url), context.isActive else { return nil }
        retired = true
      }
      return Hop(url: url, retiredBaggage: retired)
    }
  }

  fileprivate typealias Injection = (headers: [String: String], retiredBaggage: Bool)

  private func inject(_ operation: Operation, _ hop: Hop, _ clean: [String: String]) -> Injection? {
    guard operation.isActive else { return nil }
    return operation.context.withContext {
      var retired = hop.retiredBaggage
      while true {
        guard propagate?(hop.url) ?? !operation.context.requiresConsent, operation.isActive else { return nil }
        var headers = clean
        telemetry.inject { headers[$0] = $1 }
        guard operation.isActive else { return nil }
        if retired || !operation.context.hasRetiredBaggage { return (headers, retired) }
        // A callback withdrew foreign baggage. Retry once without it, including both policy checks.
        guard !ignore(hop.url), operation.isActive else { return nil }
        retired = true
      }
    }
  }

  public struct Scope: Sendable {
    fileprivate let client: HTTPClient
    fileprivate let operation: Operation
    fileprivate let clean: [String: String]
    fileprivate let initial: Injection?
    fileprivate let destination: URL

    public var headers: [String: String] { prepareHeaders()() }

    /// A foreign grant may have ended independently of the trace. Recompute the fields
    /// before taking the session lock, then check permission under it without calling user code.
    func prepareHeaders() -> () -> [String: String] {
      guard let initial, operation.isActive else { return { clean } }
      let retired = operation.context.hasRetiredBaggage
      let fields = retired == initial.retiredBaggage ? initial.headers : redirect(to: destination, headers: clean)
      return { operation.isActive && operation.context.hasRetiredBaggage == retired ? fields : clean }
    }

    /// Call after the application's redirect callback has chosen the final destination.
    public func redirect(to url: URL, headers: [String: String]) -> [String: String] {
      let clean = client.telemetry.removingPropagation(headers)
      guard operation.isActive, let hop = client.allowedHop(url, in: operation.context) else { return clean }
      return client.inject(operation, hop, clean)?.headers ?? clean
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
