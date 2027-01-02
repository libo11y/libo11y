import Libo11y
import Libo11yTesting
import Logging
import Testing

@Suite struct RecorderTests {
  @Test func independentHandlesRecordTheTriangle() async throws {
    var options = Libo11y.Options(serviceName: "cart")
    options.environment = .values(["OTEL_SDK_DISABLED": "true", "OTEL_PROPAGATORS": "broken"])
    let recorder = try Recorder(options)
    let other = try Recorder()
    let t = recorder.telemetry
    t.withSpan("cart") { _ in
      t.event("checkout")
      t.counter("orders").add(2)
      other.telemetry.event("unrelated")
    }
    #expect(recorder.resource["service.name"] == "cart")
    #expect(recorder.spans.map(\.name) == ["cart"])
    #expect(recorder.logs.map(\.message) == ["checkout"])
    #expect(other.spans.isEmpty && other.logs.first?.spanContext == nil)
    try recorder.assertCorrelated()
    try recorder.assertConforms()
    let metrics = recorder.collect()
    try recorder.assertTriangle(in: metrics, metric: "orders")
    #expect(throws: Recorder.Failure.self) { try other.assertTriangle(in: metrics, metric: "orders") }
    #expect(metrics.first { $0.name == "orders" }?.exemplars.first?.spanID == recorder.spans.first?.context.spanID)
    #expect(await t.shutdown().isComplete)
    #expect(recorder.spans.count == 1)
  }

  @Test func aRedactedSecretStillFailsConformance() throws {
    let recorder = try Recorder()
    recorder.telemetry.event("test", attributes: ["http.request.header.authorization": "private"])
    #expect(recorder.logs.first?.attributes["http.request.header.authorization"] == nil)
    #expect(throws: Recorder.Failure.self) { try recorder.assertConforms() }
  }
}

extension RecorderTests {
  @Test func registeredEventsRequireTheirFields() throws {
    let recorder = try Recorder()
    recorder.telemetry.event(Spec.Event.requestSummary)
    #expect(throws: Recorder.Failure.self) { try recorder.assertConforms() }
  }

  @Test func registeredFieldsIncludeNestedLogGroups() throws {
    let recorder = try Recorder()
    recorder.telemetry.event(
      Spec.Event.requestSummary,
      attributes: [
        "http": .map(["request": .map(["method": "GET"]), "response.status_code": 200]),
        "o11y": .map(["duration": 0.1, "outcome": "success"]),
      ])
    recorder.telemetry.event(Spec.Event.telemetryConfigured, attributes: ["o11y.config": .map(["sampler": "on"])])
    try recorder.assertConforms()
  }

  @Test func registeredEventsFromLoggerMetadataAreChecked() throws {
    let recorder = try Recorder()
    recorder.telemetry.logger(label: "shop").info("summary", metadata: ["event.name": "o11y.request.summary"])
    #expect(throws: Recorder.Failure.self) { try recorder.assertConforms() }
  }
}

extension RecorderTests {
  @Test func recursiveCollectionCannotBlockItsOwnCallback() throws {
    let recorder = try Recorder()
    let registration = recorder.telemetry.observableCounter("stock") { [weak recorder] observer in
      _ = recorder?.collect()
      observer.observe(1)
    }
    defer { registration.cancel() }
    #expect(recorder.collect().contains { $0.name == "stock" })
  }
}
