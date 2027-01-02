import Foundation
import Libo11y

/// HTTP instrumentation for a framework's request and response hooks.
public struct HTTPServer: Sendable {
  private let telemetry: Telemetry
  private let publicEndpoint: Bool
  private let ignorePaths: [String]
  private let filter: @Sendable (_ method: String, _ path: String) -> Bool
  private let serverTiming: Bool
  private let canonicalLine: Bool

  /// A public endpoint starts a new trace and links to its caller. With the SDK disabled
  /// it still refuses the caller's trace as a parent, while retaining baggage. Ignored paths
  /// are shell patterns in which a wildcard never spans a slash.
  public init(
    _ telemetry: Telemetry, publicEndpoint: Bool = false, ignorePaths: [String] = [],
    filter: @escaping @Sendable (_ method: String, _ path: String) -> Bool = { _, _ in true },
    serverTiming: Bool = false, canonicalLine: Bool = false
  ) {
    self.telemetry = telemetry
    self.publicEndpoint = publicEndpoint
    self.ignorePaths = ignorePaths
    self.filter = filter
    self.serverTiming = serverTiming
    self.canonicalLine = canonicalLine
  }

  /// Pass the route template, such as /items/{id}, separately from the request path.
  /// Run the handler inside the scope's withContext and call end when the response finishes.
  public func begin(
    method: String, path: String, route: String? = nil, headers: [String: String] = [:], scheme: String = "http"
  ) -> Scope {
    let captured = Telemetry.RequestContext(telemetry)
    let path = String(path.prefix { $0 != "?" && $0 != "#" })
    guard captured.isActive, !ignorePaths.contains(where: { fnmatch($0, path, FNM_PATHNAME) == 0 }),
      captured.withContext({ filter(method, path) }), captured.isActive
    else {
      return Scope(operation: Operation(telemetry, ignoring: captured), timing: false)
    }
    let incoming = captured.withContext { telemetry.extractFrame(headers) }
    let operation = Operation(
      telemetry, captured, Method(method), attributes: ["url.path": .string(path), "url.scheme": .string(scheme)],
      route: route == "" ? nil : route, incoming: incoming, publicEndpoint: publicEndpoint, canonical: canonicalLine)
    return Scope(operation: operation, timing: serverTiming)
  }

  public struct Scope: Sendable {
    fileprivate let operation: Operation
    fileprivate let timing: Bool

    public func withContext<Result>(_ body: () throws -> Result) rethrows -> Result {
      try operation.context.withContext(body)
    }

    public nonisolated(nonsending) func withContext<Result>(
      _ body: nonisolated(nonsending) () async throws -> Result
    ) async rethrows -> Result {
      try await operation.context.withContext(body)
    }

    /// The Server-Timing response header, preserving any entries that the handler supplied.
    public func serverTiming(contentType: String, existing: String? = nil) -> String? {
      let mime = contentType.prefix { $0 != ";" }.trimmingCharacters(in: .whitespaces).lowercased()
      guard timing, mime == "text/html", operation.isActive,
        let traceparent = operation.context.traceparent
      else { return existing }
      let entry = "traceparent;desc=\"\(traceparent)\""
      if let existing, !existing.isEmpty { return existing + ", " + entry }
      return entry
    }

    /// On a thrown error supply the status already sent to the client, or omit it for a 500.
    public func end(status: Int? = nil, error: (any Error)? = nil) {
      operation.end(status: status ?? (error == nil ? 200 : 500), error: error)
    }
  }
}
