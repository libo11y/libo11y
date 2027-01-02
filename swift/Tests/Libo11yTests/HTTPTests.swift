import Foundation
import Libo11yHTTP
import Libo11yTesting
import Testing

@testable import Libo11y

private let inbound = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
private let headers = ["TraceParent": inbound, "baggage": "account=a", "traceState": "a=b"]
private let stale = ["TRACEPARENT": "old", "TraceState": "old", "Baggage": "old", "X-Trace": "old", "id": "1"]

private struct Extra: Telemetry.Propagator {
  let fields = ["x-trace"]
  func inject(_ propagation: Telemetry.Propagation, set: (String, String) -> Void) {
    if let id = propagation.spanContext?.spanID { set("x-trace", id.description) }
  }
  func extract(_ get: (String) -> [String], into propagation: inout Telemetry.Propagation) {}
}

@Suite struct HTTPTests {
  @Test @MainActor func serverContextAndSummary() async throws {
    let recorder = try Recorder()
    let t = recorder.telemetry
    let server = HTTPServer(t, serverTiming: true, canonicalLine: true)
    let scope = server.begin(method: "get", path: "/items/42", route: "/items/{id}", headers: headers)
    #expect(t.activeSpan == nil && t.record == nil)
    var context: Telemetry.SpanContext?
    await scope.withContext {
      await Task.yield()
      context = t.activeSpan?.context
      #expect(t.baggage["account"] == "a")
      t.record?.set("items", 4)
      t.record?.set("http.response.status_code", 5)
      t.withSpan("db") { _ in }
    }
    let timing = scope.serverTiming(contentType: "Text/HTML; charset=utf-8", existing: "db;dur=1")
    #expect(timing?.hasPrefix("db;dur=1, traceparent;desc=\"00-") == true)
    #expect(timing?.contains(context?.spanID.description ?? "none") == true)
    #expect(scope.serverTiming(contentType: "application/json") == nil)
    scope.end(status: 404)
    scope.end(status: 500)
    let span = try #require(recorder.spans.last)
    #expect(span.kind == .server && span.status == .unset)
    #expect(span.parent?.isRemote == true && span.parent?.traceID == span.context.traceID)
    #expect(span.name == "GET /items/{id}" && span.context == context)
    #expect(recorder.spans.first?.parent == context)
    #expect(span.attributes["http.request.method_original"] == "get")
    #expect(recorder.logs.count == 1)
    let log = try #require(recorder.logs.first)
    #expect(log.eventName == Spec.Event.requestSummary && log.spanContext == context)
    #expect(log.attributes["http.response.status_code"] == 404)
    #expect(log.attributes["o11y.outcome"] == "success" && log.attributes["items"] == 4)
    let elapsed = Double(span.endTime - span.startTime) / 1e9
    #expect(log.attributes["http.route"] == "/items/{id}" && log.attributes["o11y.duration"] == .double(elapsed))
    try recorder.assertConforms()
    let metrics = recorder.collect()
    try recorder.assertTriangle(in: metrics, metric: "http.server.request.duration")
    let duration = try #require(metrics.first { $0.name == "http.server.request.duration" })
    guard case .histogram(_, let points) = duration.content else { Issue.record("Expected a histogram"); return }
    let point = try #require(points.first)
    #expect(point.sum == elapsed)
  }

  @Test func publicEndpointAndExclusions() throws {
    let r = try Recorder()
    let t = r.telemetry
    let server = HTTPServer(
      t, publicEndpoint: true, ignorePaths: ["/debug/*", "/health"],
      filter: { method, _ in method != "OPTIONS" }, serverTiming: true, canonicalLine: true)
    for (method, path) in [("GET", "/debug/vars"), ("GET", "/health"), ("OPTIONS", "/")] {
      let scope = server.begin(method: method, path: path, headers: headers)
      scope.withContext { #expect(t.activeSpan == nil && t.record == nil) }
      #expect(scope.serverTiming(contentType: "text/html") == nil)
      scope.end(status: 200)
    }
    #expect(r.spans.isEmpty && r.logs.isEmpty)
    let scope = server.begin(method: "unique", path: "/debug/a/b", headers: headers)
    scope.end(status: 503)
    let span = try #require(r.spans.first)
    #expect(span.name == "HTTP" && span.attributes["http.request.method"] == "_OTHER")
    #expect(span.status == .error() && span.attributes["error.type"] == "503")
    #expect(span.parent == nil && span.links.count == 1)
    #expect(span.links.first?.context.traceID != span.context.traceID)
    #expect(r.logs.first?.attributes["o11y.outcome"] == "failure")
  }

  @Test func clientRedirectsAndDuration() throws {
    var options = Libo11y.Options()
    options.propagators = [Telemetry.TraceContextPropagator(), Telemetry.BaggagePropagator(), Extra()]
    let r = try Recorder(options)
    let t = r.telemetry
    let client = HTTPClient(t, propagate: { $0.host == "shop.test" }, ignore: { $0.path == "/ignore" })
    let url = try #require(URL(string: "https://user:pass@shop.test/cart?id=4#anchor"))
    let other = try #require(URL(string: "https://other.test/"))
    let ignored = try #require(URL(string: "https://shop.test/ignore"))
    let scope = t.withPropagation(t.extractFrame(headers)) {
      client.begin(method: "POST", url: url, headers: stale)
    }
    let sent = scope.headers
    #expect(sent["traceparent"] != nil && sent["traceparent"] != inbound)
    #expect(sent["baggage"] == "account=a" && sent["tracestate"] == "a=b")
    #expect(sent["id"] == "1" && sent["x-trace"] != nil && sent.count == 5)
    #expect(scope.redirect(to: other, headers: sent) == ["id": "1"])
    #expect(scope.redirect(to: ignored, headers: stale) == ["id": "1"])
    #expect(scope.redirect(to: url, headers: stale) == sent)
    scope.withContext { t.event("invoice") }
    scope.end(status: 400)
    scope.end(status: 200)
    #expect(scope.redirect(to: url, headers: stale) == ["id": "1"])
    let skipped = client.begin(method: "GET", url: ignored, headers: stale)
    #expect(skipped.headers == ["id": "1"])
    skipped.end(status: 200)
    #expect(r.spans.count == 1)
    let span = try #require(r.spans.first)
    #expect(span.kind == .client && span.status == .error())
    #expect(span.attributes["server.address"] == "shop.test" && span.attributes["server.port"] == 443)
    #expect(span.attributes["url.full"] == "https://shop.test/cart?id=4")
    #expect(span.context.spanID.description == sent["x-trace"])
    try r.assertTriangle(in: r.collect(), metric: "http.client.request.duration")
  }

  @Test func signaturesAreRedactedWithoutRewritingOtherParameters() throws {
    let r = try Recorder()
    let query = "AWSAccessKeyId=a&Signature=b%2Fc&sig=c&X-Goog-Signature=d&s%69g=e&X-Amz-Signature=f&q=a%20b&flag"
    let url = try #require(URL(string: "https://shop.test/?\(query)"))
    HTTPClient(r.telemetry).begin(method: "GET", url: url).end(status: 200)
    let expected =
      "AWSAccessKeyId=REDACTED&Signature=REDACTED&sig=REDACTED&X-Goog-Signature=REDACTED"
      + "&s%69g=REDACTED&X-Amz-Signature=REDACTED&q=a%20b&flag"
    #expect(r.spans.first?.attributes["url.full"] == .string("https://shop.test/?" + expected))
  }

  @Test func redirectPredicatesSeeTheOriginalBaggage() throws {
    let t = try Recorder().telemetry
    let url = try #require(URL(string: "https://shop.test/"))
    let next = try #require(URL(string: "https://shop.test/next"))
    for client in [
      HTTPClient(t, propagate: { _ in t.baggage["private"] == nil }),
      HTTPClient(t, ignore: { $0.path == "/next" && t.baggage["private"] != nil }),
    ] {
      let scope = t.withBaggage(.init(header: "private=yes")) { client.begin(method: "GET", url: url) }
      #expect(scope.redirect(to: next, headers: headers).isEmpty)
      scope.end(status: 200)
    }
  }

  @Test func disabledForwardsOnlyInboundAndShutdownRemovesIt() async throws {
    var options = Libo11y.Options(serviceName: "shop", deploymentEnvironment: .test)
    options.environment = .values(["OTEL_SDK_DISABLED": "true"])
    let t = try Libo11y.make(options)
    let client = HTTPClient(t)
    let url = try #require(URL(string: "https://shop.test/"))
    #expect(client.begin(method: "GET", url: url, headers: headers).headers.isEmpty)
    let server = HTTPServer(t).begin(method: "POST", path: "/", headers: headers)
    let scope = server.withContext { client.begin(method: "GET", url: url) }
    #expect(scope.headers["traceparent"] == inbound && scope.headers["baggage"] == "account=a")
    server.withContext {
      t.withLinkedSpan("run", from: []) { _ in
        #expect(client.begin(method: "GET", url: url).headers["traceparent"] == nil)
      }
    }
    #expect(await t.shutdown().isComplete)
    #expect(scope.redirect(to: url, headers: headers).isEmpty)
    #expect(client.begin(method: "POST", url: url, headers: headers).headers.isEmpty)
  }

  @Test func requestsStayWithTheirGrant() throws {
    let gate = RecordingGate.closed()
    let spans = MemoryProcessor<SpanData>()
    let reader = MemoryMetricReader(.delta, patience: .seconds(1))
    var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
    options.environment = .hermetic
    options.spanProcessors = [spans]
    options.metricReaders = [reader]
    options.collectsProcessMetrics = false
    let t = try Libo11y.make(options, gate: gate)
    let url = try #require(URL(string: "https://user@shop.test/cart?secret=4&ok=name#part"))
    let client = HTTPClient(t, propagate: { _ in true }, allowedQueryParameters: ["ok"])
    let pending = client.begin(method: "GET", url: url, headers: headers)
    gate.open()
    #expect(pending.headers.isEmpty && pending.redirect(to: url, headers: headers).isEmpty)
    pending.withContext { t.startSpan("late").end() }
    pending.end(status: 200)
    let old = client.begin(method: "GET", url: url)
    #expect(old.headers["traceparent"] != nil)
    let ignored = HTTPClient(t, ignore: { _ in true }).begin(method: "GET", url: url)
    let excluded = HTTPServer(t, ignorePaths: ["/health"]).begin(method: "GET", path: "/health")
    t.stopRecording()
    gate.open()
    #expect(old.redirect(to: url, headers: headers).isEmpty && old.headers.isEmpty)
    ignored.withContext { t.startSpan("late delegate").end() }
    excluded.withContext { t.startSpan("late handler").end() }
    ignored.end(status: 200)
    excluded.end(status: 200)
    old.end(status: 200)
    #expect(spans.items.isEmpty && reader.collect().allSatisfy { $0.name != "http.client.request.duration" })
    let fresh = client.begin(method: "GET", url: url)
    fresh.end(status: 200)
    #expect(spans.items.first?.attributes["url.full"] == "https://shop.test/cart?ok=name")
    let defaults = HTTPClient(t).begin(method: "GET", url: url, headers: headers)
    #expect(defaults.headers.isEmpty)
    defaults.end(status: 200)
    #expect(spans.items.last?.attributes["url.full"] == "https://shop.test/cart")
  }
}

extension HTTPTests {
  @Test(arguments: [false, true]) func bothPredicatesMustApproveTheSameBaggage(_ redirect: Bool) throws {
    let gate = RecordingGate.closed()
    gate.open()
    var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
    options.environment = .hermetic
    let app = try Libo11y.make(options, gate: gate)
    let baggage = app.withBaggage(.init(header: "permit=1")) { app.baggage }
    var config = Libo11y.Options()
    config.propagators = [Telemetry.TraceContextPropagator(), Telemetry.BaggagePropagator(), Extra()]
    let recorder = try Recorder(config)
    let service = recorder.telemetry
    let start = try #require(URL(string: "https://shop.test/"))
    let target = try #require(URL(string: "https://shop.test/target"))
    let client = HTTPClient(
      service, propagate: { _ in service.baggage["permit"] == nil },
      ignore: { url in
        guard url == target else { return false }
        let allowed = service.baggage["permit"] != nil
        app.stopRecording()
        return !allowed
      })
    let scope = service.withBaggage(baggage) {
      client.begin(method: "GET", url: redirect ? start : target, headers: stale)
    }
    let fields = redirect ? scope.redirect(to: target, headers: stale) : scope.headers
    #expect(fields == ["id": "1"])
    scope.end(status: 200)
    if !redirect { #expect(recorder.spans.isEmpty) }
  }

  @Test(arguments: [false, true]) func revokedBaggageKeepsIndependentTrace(_ duringInjection: Bool) throws {
    let gate = RecordingGate.closed()
    gate.open()
    var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
    options.environment = .hermetic
    let app = try Libo11y.make(options, gate: gate)
    let baggage = app.withBaggage(.init(header: "user=old")) { app.baggage }
    var config = Libo11y.Options()
    config.allowsBaggage = { _ in
      if duringInjection { app.stopRecording() }
      return true
    }
    let service = try Recorder(config).telemetry
    let url = try #require(URL(string: "https://shop.test/"))
    let scope = service.withBaggage(baggage) {
      HTTPClient(service).begin(method: "GET", url: url, headers: ["id": "a"])
    }
    if !duringInjection { #expect(scope.headers["baggage"] == "user=old") }
    let parent = try #require(scope.headers["traceparent"])
    if !duringInjection { app.stopRecording() }
    #expect(scope.headers == ["id": "a", "traceparent": parent])
    #expect(scope.redirect(to: url, headers: headers) == ["traceparent": parent])
    scope.end(status: 200)
  }

  @Test func errorsNeverRecordTheRawURL() throws {
    struct Failed: Error, CustomStringConvertible {
      let description: String
    }
    let r = try Recorder()
    let url = try #require(URL(string: "https://guest:private@shop.test/path#fragment"))
    let scope = HTTPClient(r.telemetry).begin(method: "GET", url: url)
    scope.end(error: Failed(description: url.absoluteString))
    let span = try #require(r.spans.first)
    #expect(span.status == .error() && span.attributes["error.type"] == .string(typeName(of: Failed(description: ""))))
    #expect(span.events.first?.name == "exception" && span.events.first?.attributes["exception.message"] == nil)
    #expect(span.attributes["url.full"] == "https://shop.test/path")
  }
}
