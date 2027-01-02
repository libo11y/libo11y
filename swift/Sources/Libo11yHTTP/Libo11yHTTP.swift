import Dispatch
import Foundation
@_exported import Libo11y

/// Fields shared by server and client spans. The raw method never becomes a metric label.
struct Method {
  let name: String
  let fields: [String: AttributeValue]

  init(_ original: String) {
    let upper = original.uppercased()
    let method: String
    switch upper {
    case "CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE": method = upper
    default: method = "_OTHER"
    }
    name = method == "_OTHER" ? "HTTP" : method
    var fields = ["http.request.method": AttributeValue.string(method)]
    if !original.isEmpty, original != method || method == "_OTHER" {
      fields["http.request.method_original"] = .string(original)
    }
    self.fields = fields
  }
}

/// A single request, including any redirects. Its end may race a cancellation.
final class Operation: Sendable {
  private let telemetry: Telemetry
  let context: Telemetry.RequestContext
  private let start = DispatchTime.now()
  private let span: Telemetry.Span?
  private let labels: [String: AttributeValue]
  private let server: Bool
  private let canonical: Bool
  private let ended = Lock(false)

  /// An excluded request has no span, but its callbacks still belong to the original grant.
  init(_ telemetry: Telemetry, ignoring context: Telemetry.RequestContext) {
    self.telemetry = telemetry
    self.context = context
    span = nil
    labels = [:]
    server = false
    canonical = false
  }

  init(
    _ telemetry: Telemetry, _ captured: Telemetry.RequestContext, _ method: Method,
    attributes: [String: AttributeValue], route: String? = nil, incoming: Telemetry.Propagation? = nil,
    publicEndpoint: Bool = false, canonical: Bool = false
  ) {
    self.telemetry = telemetry
    server = incoming != nil
    self.canonical = canonical
    var labels = method.fields
    if let route { labels["http.route"] = .string(route) }
    for key in ["url.scheme", "server.address", "server.port"] { labels[key] = attributes[key] }
    self.labels = labels
    var context = captured
    span = context.start(
      method.name + (route.map { " " + $0 } ?? ""), kind: server ? .server : .client, incoming: incoming,
      publicEndpoint: publicEndpoint, canonicalLine: canonical, attributes: labels.merging(attributes) { $1 })
    self.context = context
  }

  var isActive: Bool { span != nil && context.isActive && !ended.withLock { $0 } }

  func end(status: Int?, error: (any Error)?) {
    guard
      !ended.withLock({ value in
        defer { value = true }; return value
      }), let span
    else { return }
    guard context.isActive else { span.end(); return }
    var fields = labels
    if let status {
      fields["http.response.status_code"] = .int(status)
      span.setAttribute("http.response.status_code", .int(status))
    }
    let cancelled = !server && error is CancellationError
    let failed = !cancelled && (error != nil || (status ?? 0) >= (server ? 500 : 400))
    if failed {
      // URL loading errors can contain the complete, unsanitized request URL.
      let type = error.map(typeName) ?? String(status ?? 0)
      fields["error.type"] = .string(type)
      span.setAttribute("error.type", .string(type))
      span.setStatus(.error())
      if error != nil { span.addEvent("exception", attributes: ["exception.type": .string(type)]) }
    }
    let elapsed = span.endAndMeasure() ?? (DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds)
    let seconds = Double(elapsed) / 1e9
    context.withContext {
      if canonical {
        var summary = fields
        summary["o11y.duration"] = .double(seconds)
        summary["o11y.outcome"] = failed ? "failure" : "success"
        telemetry.record?.emit(as: Spec.Event.requestSummary, attributes: summary)
      }
      fields["http.request.method_original"] = nil
      let name = server ? "http.server.request.duration" : "http.client.request.duration"
      telemetry.histogram(
        name, unit: "s", buckets: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]
      )
      .record(seconds, attributes: fields)
    }
  }
}
