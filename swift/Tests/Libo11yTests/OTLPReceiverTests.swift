import Foundation
import Libo11yTesting
import SwiftProtobuf
import Testing

@testable import Libo11y

@Suite(.enabled(if: canExport)) struct OTLPReceiverTests {
  @Test(arguments: ["gzip", "none"]) func roundTrip(_ compression: String) async throws {
    let receiver = try OTLPReceiver()
    defer { receiver.stop() }
    var options = Libo11y.Options(serviceName: "shop", deploymentEnvironment: .test)
    options.environment = .values([
      "OTEL_EXPORTER_OTLP_ENDPOINT": receiver.endpoint,
      "OTEL_EXPORTER_OTLP_HEADERS": "client=test",
      "OTEL_EXPORTER_OTLP_COMPRESSION": compression,
      "OTEL_BSP_SCHEDULE_DELAY": "600000", "OTEL_BLRP_SCHEDULE_DELAY": "600000",
      "OTEL_METRIC_EXPORT_INTERVAL": "600000",
    ])
    options.writesLogsToConsole = false
    options.collectsProcessMetrics = false
    let t = try Libo11y.make(options)
    t.withSpan("checkout") { _ in
      t.event("paid", attributes: ["http.request.header.authorization": "hidden-value"])
      t.counter("orders").add(1)
    }
    #expect(await t.shutdown(timeout: .seconds(60)).isComplete)
    let requests = receiver.requests
    #expect(requests.count == 3)
    #expect(requests.allSatisfy { $0.headers["client"] == "test" })
    #expect(requests.allSatisfy { ($0.headers["content-encoding"] == "gzip") == (compression == "gzip") })
    #expect(requests.allSatisfy { !$0.body.contains(Array("hidden-value".utf8)) })
    let traces = try #require(requests.first { $0.signal == .traces })
    let logs = try #require(requests.first { $0.signal == .logs })
    let metrics = try #require(requests.first { $0.signal == .metrics })
    let span = try #require(
      TraceRequest(serializedBytes: traces.body).resourceSpans.first?.scopeSpans.first?.spans.first)
    let log = try #require(
      LogsRequest(serializedBytes: logs.body).resourceLogs.first?.scopeLogs.first?.logRecords.first)
    let all = try MetricsRequest(serializedBytes: metrics.body).resourceMetrics.flatMap(\.scopeMetrics).flatMap(
      \.metrics)
    let exemplar = try #require(all.first { $0.name == "orders" }?.sum.dataPoints.first?.exemplars.first)
    #expect(span.name == "checkout" && log.body.stringValue == "paid")
    #expect(span.traceID.count == 16 && span.spanID.count == 8)
    #expect(span.traceID == log.traceID && span.spanID == log.spanID)
    #expect(span.traceID == exemplar.traceID && span.spanID == exemplar.spanID)
    receiver.stop()
    #expect(receiver.requests.count == 3)
  }
}
