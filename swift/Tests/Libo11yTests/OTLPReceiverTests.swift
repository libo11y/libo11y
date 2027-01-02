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
      "OTEL_EXPORTER_OTLP_ENDPOINT": receiver.endpoint + (compression == "none" ? "?key=test" : ""),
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

  @Test func rejectsInvalidRequestsWithoutCollectingThem() throws {
    let receiver = try OTLPReceiver()
    defer { receiver.stop() }
    let port = try #require(URL(string: receiver.endpoint)?.port)
    func reject(_ head: String, body: [UInt8] = []) throws {
      let socket = try connect(to: UInt16(port))
      defer { close(socket) }
      ignoreBrokenPipe(socket)
      try #require(sendAll(Array((head + "\r\n\r\n").utf8) + body, socket))
      var response = [UInt8](repeating: 0, count: 12)
      var timeout = timeval(tv_sec: 10, tv_usec: 0)
      try #require(setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0)
      let count = recv(socket, &response, response.count, Int32(MSG_WAITALL))
      #expect(String(decoding: response.prefix(max(0, count)), as: UTF8.self) == "HTTP/1.1 400")
    }
    try reject("POST /v1/resource HTTP/1.1\r\nContent-Length: 0")
    let post = "POST /v1/logs HTTP/1.1\r\n"
    try reject(post + "Content-Length: 16777217")
    try reject(post + "Content-Length: 0\r\nTransfer-Encoding: chunked")
    let large = try #require(Gzip.compress([UInt8](repeating: 0, count: (16 << 20) + 1)))
    for body in [[1, 2, 3], large] {
      try reject(post + "Content-Encoding: gzip\r\nContent-Length: \(body.count)", body: body)
    }
    #expect(receiver.requests.isEmpty)
  }

  @Test func stopClosesAnIdleConnection() throws {
    let receiver = try OTLPReceiver()
    let port = try #require(URL(string: receiver.endpoint)?.port)
    let socket = try connect(to: UInt16(port))
    defer { close(socket) }
    receiver.stop()
    var event = pollfd(fd: socket, events: Int16(POLLIN), revents: 0)
    try #require(poll(&event, 1, 3000) == 1)
    var byte: UInt8 = 0
    let count = read(socket, &byte, 1)
    #expect(count == 0 || (count < 0 && errno == ECONNRESET))
    #expect(receiver.requests.isEmpty)
  }
}
