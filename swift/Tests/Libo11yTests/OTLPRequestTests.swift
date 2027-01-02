import Foundation
import Logging
import SwiftProtobuf
import Testing

@testable import Libo11y
@testable import Libo11yPolicy
@testable import Libo11ySpec

typealias TraceRequest = Opentelemetry_Proto_Collector_Trace_V1_ExportTraceServiceRequest
typealias MetricsRequest = Opentelemetry_Proto_Collector_Metrics_V1_ExportMetricsServiceRequest
typealias LogsRequest = Opentelemetry_Proto_Collector_Logs_V1_ExportLogsServiceRequest
private typealias AnyValue = Opentelemetry_Proto_Common_V1_AnyValue
private typealias KeyValue = Opentelemetry_Proto_Common_V1_KeyValue

private func value(_ value: AnyValue.OneOf_Value) -> AnyValue { .with { $0.value = value } }

private func pair(_ key: String, _ content: AnyValue.OneOf_Value) -> KeyValue {
  .with { ($0.key, $0.value) = (key, value(content)) }
}

/// Whether a field of `message`, or of a message in it, is one that the official definitions do not have.
private func hasUnknownFields(_ message: any Message) -> Bool {
  struct Finder: Visitor {
    var found = false
    mutating func visitUnknown(bytes: Data) throws { found = found || !bytes.isEmpty }
    mutating func visitSingularMessageField<M: Message>(value: M, fieldNumber: Int) throws {
      try value.traverse(visitor: &self)
    }
    mutating func visitRepeatedMessageField<M: Message>(value: [M], fieldNumber: Int) throws {
      for message in value { try message.traverse(visitor: &self) }
    }
    mutating func visitSingularDoubleField(value: Double, fieldNumber: Int) throws {}
    mutating func visitSingularFixed64Field(value: UInt64, fieldNumber: Int) throws {}
    mutating func visitSingularSFixed64Field(value: Int64, fieldNumber: Int) throws {}
    mutating func visitSingularInt64Field(value: Int64, fieldNumber: Int) throws {}
    mutating func visitSingularUInt64Field(value: UInt64, fieldNumber: Int) throws {}
    mutating func visitSingularBoolField(value: Bool, fieldNumber: Int) throws {}
    mutating func visitSingularStringField(value: String, fieldNumber: Int) throws {}
    mutating func visitSingularBytesField(value: Data, fieldNumber: Int) throws {}
    mutating func visitSingularEnumField<E: SwiftProtobuf.Enum>(value: E, fieldNumber: Int) throws {}
    mutating func visitMapField<Key, Value: MapValueType>(
      fieldType: _ProtobufMap<Key, Value>.Type, value: _ProtobufMap<Key, Value>.BaseType, fieldNumber: Int
    ) throws {}
    mutating func visitMapField<Key, Value>(
      fieldType: _ProtobufEnumMap<Key, Value>.Type, value: _ProtobufEnumMap<Key, Value>.BaseType, fieldNumber: Int
    ) throws where Value.RawValue == Int {}
    mutating func visitMapField<Key, Value>(
      fieldType: _ProtobufMessageMap<Key, Value>.Type, value: _ProtobufMessageMap<Key, Value>.BaseType,
      fieldNumber: Int
    ) throws {}
  }
  var finder = Finder()
  try? message.traverse(visitor: &finder)
  return finder.found
}

private func decode<Request: Message>(_ bytes: [UInt8]) throws -> Request {
  let request = try Request(serializedBytes: bytes)
  #expect(!hasUnknownFields(request))
  return request
}

private let resource = Resource(attributes: ["service.name": "shop", "n": -1])

@Suite struct OTLPRequestTests {
  @Test func theseTestsNoticeAnUnknownField() throws {
    let span = SpanData(
      context: .init(traceID: .random(), spanID: .random()), parent: nil, kind: .server, startTime: 1, name: "s")
    let bytes = OTLPRequest.traces([span], resource)
    #expect(hasUnknownFields(try TraceRequest(serializedBytes: bytes + [0x48, 0x01])))
    // In the resource, which is the first field of the first field.
    var inner = ProtobufWriter()
    inner.message(1) { $0.message(1) { $0.varint(9, 1) } }
    #expect(hasUnknownFields(try TraceRequest(serializedBytes: inner.bytes)))
  }

  @Test func writesEveryPartOfASpan() throws {
    let trace = Telemetry.TraceID(high: 1, low: 2)
    let state = try #require(Telemetry.TraceState(header: "a=1,b=2"))
    let context = Telemetry.SpanContext(traceID: trace, spanID: .init(value: 3), flags: 0x03, traceState: state)
    let parent = Telemetry.SpanContext(traceID: trace, spanID: .init(value: 4), flags: 1, isRemote: true)
    let linked = Telemetry.SpanContext(
      traceID: .init(high: 5, low: 6), spanID: .init(value: 7), flags: 1, traceState: state, isRemote: true)
    var span = SpanData(context: context, parent: parent, kind: .consumer, startTime: 10, name: "réad")
    span.endTime = .max
    span.attributes = ["b": 1, "a": "x"]
    span.events = [.init(name: "e", time: 11, attributes: ["k": true], droppedAttributeCount: 1)]
    span.links = [.init(context: linked, attributes: ["l": 0.5], droppedAttributeCount: 2)]
    (span.droppedAttributeCount, span.droppedEventCount, span.droppedLinkCount) = (3, 4, .max)
    span.status = .error("bad")

    let request: TraceRequest = try decode(OTLPRequest.traces([span], resource))
    let want = TraceRequest.with { request in
      request.resourceSpans = [
        .with {
          $0.resource.attributes = [pair("n", .intValue(-1)), pair("service.name", .stringValue("shop"))]
          $0.schemaURL = Spec.schemaURL
          $0.scopeSpans = [
            .with {
              ($0.scope.name, $0.scope.version) = ("github.com/libo11y/libo11y/swift", libo11yVersion)
              $0.spans = [
                .with {
                  $0.traceID = Data([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2])
                  $0.spanID = Data([0, 0, 0, 0, 0, 0, 0, 3])
                  $0.traceState = "a=1,b=2"
                  $0.parentSpanID = Data([0, 0, 0, 0, 0, 0, 0, 4])
                  $0.flags = 0x303
                  $0.name = "réad"
                  $0.kind = .consumer
                  ($0.startTimeUnixNano, $0.endTimeUnixNano) = (10, .max)
                  $0.attributes = [pair("a", .stringValue("x")), pair("b", .intValue(1))]
                  ($0.droppedAttributesCount, $0.droppedEventsCount, $0.droppedLinksCount) = (3, 4, .max)
                  $0.events = [
                    .with {
                      ($0.timeUnixNano, $0.name, $0.droppedAttributesCount) = (11, "e", 1)
                      $0.attributes = [pair("k", .boolValue(true))]
                    }
                  ]
                  $0.links = [
                    .with {
                      $0.traceID = Data([0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, 6])
                      $0.spanID = Data([0, 0, 0, 0, 0, 0, 0, 7])
                      ($0.traceState, $0.flags, $0.droppedAttributesCount) = ("a=1,b=2", 0x301, 2)
                      $0.attributes = [pair("l", .doubleValue(0.5))]
                    }
                  ]
                  ($0.status.code, $0.status.message) = (.error, "bad")
                }
              ]
            }
          ]
        }
      ]
    }
    #expect(request == want)
  }

  @Test(arguments: [
    (Telemetry.Span.Kind.internal, Opentelemetry_Proto_Trace_V1_Span.SpanKind.internal), (.server, .server),
    (.client, .client), (.producer, .producer), (.consumer, .consumer),
  ])
  func writesTheKind(_ kind: Telemetry.Span.Kind, _ want: Opentelemetry_Proto_Trace_V1_Span.SpanKind) throws {
    let context = Telemetry.SpanContext(traceID: .random(), spanID: .random())
    var span = SpanData(context: context, parent: nil, kind: kind, startTime: 1, name: "s")
    span.status = .ok
    let request: TraceRequest = try decode(OTLPRequest.traces([span], resource))
    let read = try #require(request.resourceSpans.first?.scopeSpans.first?.spans.first)
    #expect(read.kind == want && read.status.code == .ok && read.parentSpanID.isEmpty && read.flags == 0x100)
  }

  @Test func writesEveryValueAndKeepsZeros() throws {
    let values: [(AttributeValue, AnyValue.OneOf_Value)] = [
      ("", .stringValue("")), (false, .boolValue(false)), (0, .intValue(0)), (.int(.min), .intValue(.min)),
      (.int(.max), .intValue(.max)), (0.0, .doubleValue(0)), (.double(-0.0), .doubleValue(-0.0)),
      (.double(.infinity), .doubleValue(.infinity)), (.bytes([]), .bytesValue(Data())),
      (.bytes([0, 255]), .bytesValue(Data([0, 255]))), ([], .arrayValue(.init())),
      ([0, ""], .arrayValue(.with { $0.values = [value(.intValue(0)), value(.stringValue(""))] })),
      (.map([:]), .kvlistValue(.init())),
      (
        ["b": ["c": 1], "a": []],
        .kvlistValue(
          .with {
            $0.values = [
              pair("a", .arrayValue(.init())),
              pair("b", .kvlistValue(.with { $0.values = [pair("c", .intValue(1))] })),
            ]
          })
      ),
    ]
    for (given, want) in values {
      let request: LogsRequest = try decode(OTLPRequest.logs([], Resource(attributes: ["k": given])))
      let read = try #require(request.resourceLogs.first?.resource.attributes.first)
      #expect(read == pair("k", want), "\(given)")
    }
    let nan: LogsRequest = try decode(OTLPRequest.logs([], Resource(attributes: ["k": .double(.nan)])))
    #expect(nan.resourceLogs.first?.resource.attributes.first?.value.doubleValue.isNaN == true)
  }

  @Test func filesRecordsUnderTheirLogger() throws {
    func record(_ message: String, logger: String?, event: String? = nil, _ span: Telemetry.SpanContext? = nil)
      -> Telemetry.LogRecord
    {
      var record = Telemetry.LogRecord(
        nanoseconds: 5, level: .warning, message: message, eventName: event, spanContext: span,
        attributes: ["code.line.number": "mine"], logger: logger,
        source: logger == nil ? nil : .init(file: "App/a.swift", function: "f()", line: 7), token: nil)
      record.droppedAttributeCount = 2
      record.addSource()
      return record
    }
    let span = Telemetry.SpanContext(traceID: .init(high: 1, low: 2), spanID: .init(value: 3), flags: 1)
    let records = [
      record("1", logger: "b"), record("", logger: "a"), record("3", logger: "b"),
      record("e", logger: nil, event: "e", span),
    ]
    let request: LogsRequest = try decode(OTLPRequest.logs(records, resource))
    let found = try #require(request.resourceLogs.first)
    #expect(request.resourceLogs.count == 1 && found.schemaURL == Spec.schemaURL)
    #expect(found.scopeLogs.map(\.scope.name) == ["b", "a", "github.com/libo11y/libo11y/swift"])
    #expect(found.scopeLogs.map(\.scope.version) == ["", "", libo11yVersion])
    #expect(
      found.scopeLogs.map { $0.logRecords.map(\.body) } == [
        [value(.stringValue("1")), value(.stringValue("3"))], [value(.stringValue(""))], [value(.stringValue("e"))],
      ])
    let want = Opentelemetry_Proto_Logs_V1_LogRecord.with {
      ($0.timeUnixNano, $0.observedTimeUnixNano, $0.severityNumber, $0.severityText) = (5, 5, .warn, "WARN")
      $0.body = value(.stringValue("e"))
      $0.attributes = [pair("code.line.number", .stringValue("mine"))]
      ($0.droppedAttributesCount, $0.flags, $0.eventName) = (2, 1, "e")
      $0.traceID = Data([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2])
      $0.spanID = Data([0, 0, 0, 0, 0, 0, 0, 3])
    }
    #expect(found.scopeLogs.last?.logRecords == [want])
    let first = try #require(found.scopeLogs.first?.logRecords.first)
    #expect(
      first.attributes == [
        pair("code.file.path", .stringValue("App/a.swift")), pair("code.function.name", .stringValue("f()")),
        pair("code.line.number", .stringValue("mine")),
      ])
    #expect(first.traceID.isEmpty && first.spanID.isEmpty && first.flags == 0 && first.eventName.isEmpty)
  }

  @Test(arguments: Logger.Level.allCases) func writesTheSeverity(_ level: Logger.Level) throws {
    let record = Telemetry.LogRecord(
      nanoseconds: 1, level: level, message: "", eventName: nil, spanContext: nil, attributes: [:], logger: nil,
      source: nil, token: nil)
    let request: LogsRequest = try decode(OTLPRequest.logs([record], resource))
    let read = try #require(request.resourceLogs.first?.scopeLogs.first?.logRecords.first)
    #expect(read.severityNumber.rawValue == level.severityNumber && read.severityText == level.severityText)
  }
}

@Suite struct PartialSuccessTests {
  private typealias Response = Opentelemetry_Proto_Collector_Trace_V1_ExportTraceServiceResponse

  private func read(_ rejected: Int64, _ message: String) throws -> PartialSuccess? {
    let response = Response.with {
      ($0.partialSuccess.rejectedSpans, $0.partialSuccess.errorMessage) = (rejected, message)
    }
    return PartialSuccess(try response.serializedBytes())
  }

  @Test func readsWhatTheCollectorRejected() throws {
    let both = try #require(try read(300, "too old"))
    #expect(both.rejected == 300 && both.message == "too old")
    #expect(try read(0, "slow down")?.message == "slow down" && read(7, "")?.rejected == 7)
    #expect(try read(0, "") == nil && PartialSuccess([]) == nil)
  }

  @Test func ignoresWhatItDoesNotKnow() {
    // Field 9 as each wire type, around a rejected count of 1.
    let unknown: [UInt8] = [0x48, 0x01, 0x49, 1, 2, 3, 4, 5, 6, 7, 8, 0x4D, 1, 2, 3, 4, 0x4A, 0x01, 0xFF]
    let inner = unknown + [0x08, 0x01] + unknown
    #expect(PartialSuccess(unknown + [0x0A, UInt8(inner.count)] + inner)?.rejected == 1)
  }

  @Test(
    arguments: [
      [0x0A], [0x0A, 0x05, 0x08], [0x80], [0x0B], [0x00, 0x00], [0x0A, 0x02, 0x10, 0x80], Array("<html>".utf8),
      [0x0A] + [UInt8](repeating: 0xFF, count: 9) + [0x01], [UInt8](repeating: 0xFF, count: 11), [0x09, 1], [0x0D, 1],
    ] as [[UInt8]])
  func anythingElseSaysNothing(_ reply: [UInt8]) { #expect(PartialSuccess(reply) == nil) }

  // MARK: Metrics

  private func decoded(_ metric: MetricData) throws -> Opentelemetry_Proto_Metrics_V1_Metric {
    let request: MetricsRequest = try decode(OTLPRequest.metrics([metric], resource))
    return try #require(request.resourceMetrics.first?.scopeMetrics.first?.metrics.first)
  }

  private func metric(_ content: MetricData.Content, scope: String = OTLPRequest.scopeName) -> MetricData {
    MetricData(scope: scope, name: "n", unit: "s", description: "d", content: content)
  }

  @Test func writesASum() throws {
    let exemplar = MetricData.Exemplar(
      value: .int(-4), time: 9, traceID: .init(high: 1, low: 2), spanID: .init(value: 3), attributes: ["left": "x"])
    let points: [MetricData.NumberPoint] = [
      .init(attributes: ["b": 1, "a": true], start: 1, time: 2, value: .int(-3), exemplars: [exemplar]),
      .init(start: 1, time: 2, value: .int(0)), .init(start: 1, time: 2, value: .double(0)),
      .init(start: 1, time: 2, value: .double(-0.5), exemplars: [.init(value: .double(0), time: 9)]),
    ]
    let found = try decoded(metric(.sum(isMonotonic: true, .delta, points)))
    let want = Opentelemetry_Proto_Metrics_V1_Metric.with { metric in
      (metric.name, metric.unit, metric.description_p) = ("n", "s", "d")
      metric.sum.isMonotonic = true
      metric.sum.aggregationTemporality = .delta
      metric.sum.dataPoints = [
        .with {
          $0.attributes = [pair("a", .boolValue(true)), pair("b", .intValue(1))]
          ($0.startTimeUnixNano, $0.timeUnixNano, $0.asInt) = (1, 2, -3)
          $0.exemplars = [
            .with {
              ($0.timeUnixNano, $0.asInt) = (9, -4)
              $0.traceID = Data([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2])
              $0.spanID = Data([0, 0, 0, 0, 0, 0, 0, 3])
              $0.filteredAttributes = [pair("left", .stringValue("x"))]
            }
          ]
        },
        .with { ($0.startTimeUnixNano, $0.timeUnixNano, $0.asInt) = (1, 2, 0) },
        .with { ($0.startTimeUnixNano, $0.timeUnixNano, $0.asDouble) = (1, 2, 0) },
        .with {
          ($0.startTimeUnixNano, $0.timeUnixNano, $0.asDouble) = (1, 2, -0.5)
          $0.exemplars = [.with { ($0.timeUnixNano, $0.asDouble) = (9, 0) }]
        },
      ]
    }
    #expect(found == want)
    let level = try decoded(metric(.sum(isMonotonic: false, .cumulative, [])))
    #expect(!level.sum.isMonotonic && level.sum.aggregationTemporality == .cumulative)
  }

  @Test func writesAGauge() throws {
    let found = try decoded(metric(.gauge([.init(start: 1, time: 2, value: .double(1.5))])))
    let want = Opentelemetry_Proto_Metrics_V1_Metric.with { metric in
      (metric.name, metric.unit, metric.description_p) = ("n", "s", "d")
      metric.gauge.dataPoints = [.with { ($0.startTimeUnixNano, $0.timeUnixNano, $0.asDouble) = (1, 2, 1.5) }]
    }
    #expect(found == want)
  }

  @Test func writesAHistogram() throws {
    let points: [MetricData.HistogramPoint] = [
      .init(
        attributes: ["a": 1], start: 1, time: 2, count: 300, sum: -1.5, min: -2, max: 0, bounds: [-1, 0.5],
        bucketCounts: [299, 1, 0], exemplars: [.init(value: .double(0), time: 9)]),
      // A minimum of zero is there, and not missing.
      .init(start: 1, time: 2, count: 1, sum: 0, min: 0, max: 0, bounds: [], bucketCounts: [1]),
      .init(start: 1, time: 2, count: 1, sum: nil, min: -1, max: -1, bounds: [], bucketCounts: [1]),
    ]
    let found = try decoded(metric(.histogram(.cumulative, points)))
    let want = Opentelemetry_Proto_Metrics_V1_Metric.with { metric in
      (metric.name, metric.unit, metric.description_p) = ("n", "s", "d")
      metric.histogram.aggregationTemporality = .cumulative
      metric.histogram.dataPoints = [
        .with {
          $0.attributes = [pair("a", .intValue(1))]
          ($0.startTimeUnixNano, $0.timeUnixNano, $0.count) = (1, 2, 300)
          ($0.sum, $0.min, $0.max) = (-1.5, -2, 0)
          ($0.explicitBounds, $0.bucketCounts) = ([-1, 0.5], [299, 1, 0])
          $0.exemplars = [.with { ($0.timeUnixNano, $0.asDouble) = (9, 0) }]
        },
        .with {
          ($0.startTimeUnixNano, $0.timeUnixNano, $0.count, $0.bucketCounts) = (1, 2, 1, [1])
          ($0.sum, $0.min, $0.max) = (0, 0, 0)
        },
        .with {
          ($0.startTimeUnixNano, $0.timeUnixNano, $0.count, $0.bucketCounts) = (1, 2, 1, [1])
          ($0.min, $0.max) = (-1, -1)
        },
      ]
    }
    #expect(found == want)
  }

  @Test func groupsMetricsByTheirScope() throws {
    let empty = MetricData.Content.gauge([])
    let request: MetricsRequest = try decode(
      OTLPRequest.metrics([metric(empty, scope: "a"), metric(empty), metric(empty, scope: "a")], resource))
    let resourceMetrics = try #require(request.resourceMetrics.first)
    #expect(resourceMetrics.schemaURL == Spec.schemaURL && resourceMetrics.resource.attributes.count == 2)
    #expect(resourceMetrics.scopeMetrics.map(\.scope.name) == ["a", "github.com/libo11y/libo11y/swift"])
    #expect(resourceMetrics.scopeMetrics.map(\.scope.version) == ["", libo11yVersion])
    #expect(resourceMetrics.scopeMetrics.map(\.metrics.count) == [2, 1])
  }
}
