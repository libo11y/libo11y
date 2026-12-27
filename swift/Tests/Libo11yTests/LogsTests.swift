import Foundation
import Logging
import Testing

@testable import Libo11y
@testable import Libo11yPolicy

private final class MemorySink: Telemetry.LogSink {
  let records = Lock<[Telemetry.LogRecord]>([])
  let failure: (any Error)?

  init(failure: (any Error)? = nil) { self.failure = failure }

  func write(_ record: Telemetry.LogRecord) throws {
    records.withLock { $0.append(record) }
    if let failure { throw failure }
  }
}

private struct Broken: Error, CustomStringConvertible { let description = "broken" }

/// A handle that keeps its records in memory, at a sink and at an exporter.
private struct TestLogs {
  let telemetry: Telemetry
  let sink = MemorySink()
  let exported = MemoryProcessor<Telemetry.LogRecord>()

  init(_ change: (inout Telemetry.Parts) -> Void = { _ in }) throws {
    telemetry = try TestTelemetry { [sink, exported] parts in
      parts.logs.sinks = [sink]
      parts.logs.processors = [exported]
      change(&parts)
    }.telemetry
  }

  var records: [Telemetry.LogRecord] { sink.records.withLock { $0 } }

  func last() throws -> Telemetry.LogRecord { try #require(records.last) }
}

@Suite struct LogHandlerTests {
  @Test func writesToEverySinkWithTheActiveSpan() throws {
    let test = try TestLogs()
    var logger = test.telemetry.logger(label: "shop")
    logger[metadataKey: "a"] = "handler"
    logger[metadataKey: "b"] = "handler"
    let context = test.telemetry.withSpan("s") { span in
      logger.notice("hello", metadata: ["b": "call", "n": .stringConvertible(3)])
      return span.context
    }
    let record = try test.last()
    #expect(record.message == "hello" && record.level == .notice && record.logger == "shop")
    #expect(record.attributes == ["a": "handler", "b": "call", "n": 3])
    #expect(record.spanContext == context && context != nil)
    #expect(test.exported.items.count == 1)
    logger.debug("below the level")
    #expect(test.records.count == 1)
  }

  @Test func usesTheMetadataProvider() throws {
    let test = try TestLogs()
    var handler = test.telemetry.logHandler(label: "x")
    handler.metadataProvider = .init { ["a": "provider", "b": "provider"] }
    handler[metadataKey: "a"] = "handler"
    Logger(label: "x", factory: { [handler] _ in handler }).info("m", metadata: ["b": "call"])
    #expect(try test.last().attributes == ["a": "provider", "b": "call"])
  }

  @Test func namesAnError() throws {
    let test = try TestLogs()
    test.telemetry.logger(label: "x").error("m", error: Broken(), metadata: ["exception.message": "mine"])
    let attributes = try test.last().attributes
    #expect(attributes["exception.message"] == "mine")
    #expect(attributes["error.type"] == attributes["exception.type"])
    guard case .string(let type) = attributes["error.type"] else { return #expect(Bool(false)) }
    #expect(type.hasSuffix("Broken"))
  }

  @Test func forcedLogsPassEveryLevel() async throws {
    let test = try TestLogs()
    let logger = test.telemetry.logger(label: "x")
    await test.telemetry.withForcedLogs {
      await Task.yield()
      logger.trace("forced", metadata: ["host.ip": "10.0.0.1"])
    }
    logger.trace("not forced")
    #expect(test.records.map(\.message) == ["forced"])
    #expect(try test.last().attributes.isEmpty, "the policy still applies")
  }

  @Test func keepsTheTypesOfMetadata() {
    struct Point: CustomStringConvertible, Sendable { let description = "1,2" }
    let values: [(Logger.MetadataValue, AttributeValue)] = [
      (.stringConvertible(true), true), (.stringConvertible(UInt8(7)), 7),
      (.stringConvertible(UInt64.max), "18446744073709551615"), (.stringConvertible(1.5), 1.5),
      (.stringConvertible(Float(0.5)), 0.5), (.stringConvertible(Point()), "1,2"),
      (.array(["a", ["b": "c"]]), ["a", ["b": "c"]]),
    ]
    for (value, want) in values { #expect(AttributeValue(metadata: value) == want) }
  }

  @Test func boundsMetadata() throws {
    let test = try TestLogs()
    let logger = test.telemetry.logger(label: "x")
    func nested(_ depth: Int, _ wrap: (Logger.MetadataValue) -> Logger.MetadataValue) -> Logger.MetadataValue {
      (0..<depth).reduce("x") { value, _ in wrap(value) }
    }
    logger.info(
      "m",
      metadata: [
        "a": nested(16) { ["k": $0] }, "b": nested(17) { ["k": $0] }, "c": nested(17) { [$0] },
        // Two to the power of 40 values that share their storage.
        "d": nested(14) { [$0, $0, $0, $0, $0, $0, $0, $0] },
      ])
    let attributes = try test.last().attributes
    #expect(attributes["a"] != nil && attributes["b"] == nil && attributes["c"] == nil)
  }
}

@Suite struct LogPipelineTests {
  @Test func classifiesARecordOnceForAllSinks() throws {
    let policy = try SensitivityPolicy(mode: .hash(key: .init(0..<32)))
    let test = try TestLogs { $0.policy = policy }
    test.telemetry.event("e", attributes: ["host": ["ip": "10.0.0.1"], "http.request.header.authorization": "x"])
    let record = try test.last()
    guard case .map(let host) = record.attributes["host"], case .string(let token) = host["ip"] else {
      return #expect(Bool(false))
    }
    #expect(token.hasPrefix("hmac-sha256:") && record.attributes.count == 1)
    #expect(test.exported.items.first?.attributes == record.attributes)
    #expect(test.telemetry.violations.totals[.init(signal: .logs, rule: "pii_attribute")] == 1)
    #expect(test.telemetry.violations.totals[.init(signal: .logs, rule: "secret_attribute")] == 1)
  }

  @Test func theReplacerRunsBeforeThePolicy() throws {
    let seen = Lock<[String]>([])
    let test = try TestLogs {
      $0.logs.replace = { attribute in
        var attribute = attribute
        seen.withLock { $0.append((attribute.path + [attribute.key]).joined(separator: "/")) }
        switch attribute.key {
        case "drop": return nil
        case "address": attribute.key = "host.ip"
        case "fake": attribute.key = "trace_id"
        case "x": attribute.value = "changed"
        default: break
        }
        return attribute
      }
    }
    test.telemetry.event(
      "e", attributes: ["drop": 1, "address": "10.0.0.1", "fake": "1", "m": ["x": 1, "drop": 2], "list": [1, 2]])
    #expect(try test.last().attributes == ["m": ["x": "changed"], "list": [1, 2]])
    #expect(seen.withLock { $0 } == ["address", "drop", "fake", "list", "m/drop", "m/x"])
  }

  @Test func onlyLibo11yWritesTheReservedKeys() throws {
    let test = try TestLogs()
    let forged: [String: AttributeValue] = ["trace_id": "x", "span_id": "x", "event.name": "x", "": 1, "a": 1]
    test.telemetry.event("real", attributes: forged)
    #expect(try test.last().attributes == ["a": 1] && test.last().eventName == "real")
    test.telemetry.logger(label: "x").info("m", metadata: ["event.name": "mine"])
    #expect(try test.last().attributes == ["event.name": "mine"] && test.last().eventName == nil)
  }

  @Test func aFailingSinkStopsNoOther() throws {
    let (failing, errors) = (MemorySink(failure: Broken()), Lock(0))
    let test = try TestLogs {
      $0.logs.sinks.insert(failing, at: 0)
      $0.report = { _ in errors.withLock { $0 += 1 } }
    }
    test.telemetry.event("e")
    #expect(test.records.count == 1 && test.exported.items.count == 1 && errors.withLock { $0 } == 1)
    #expect(throws: Broken.self) { try test.telemetry.write(.info, "m", [:], eventName: nil) }
  }

  @Test func exportKeepsItsLimits() throws {
    let test = try TestLogs {
      $0.logs.limits = LogLimits([
        "OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT": "1", "OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT": "2",
      ])
    }
    test.telemetry.event("e", attributes: ["a": "long", "b": 1])
    #expect(try test.last().attributes.count == 2)
    #expect(test.exported.items[0].attributes == ["a": "lo"] && test.exported.items[0].droppedAttributeCount == 1)
  }

  @Test func aDisabledHandleStillLogs() throws {
    let test = try TestLogs { $0.isDisabled = true }
    test.telemetry.event("e")
    #expect(test.records.count == 1 && test.exported.items.isEmpty)
  }

  @Test func aClosedGateWritesNothing() throws {
    let gate = RecordingGate.closed()
    let test = try TestLogs { $0.gate = gate }
    test.telemetry.event("before")
    gate.open()
    test.telemetry.withRecord { record in
      record.set("a", 1)
      test.telemetry.event("during")
      test.telemetry.stopRecording()
      gate.open()
      #expect(test.telemetry.record == nil)
    }
    #expect(test.records.map(\.message) == ["during"] && test.exported.items.isEmpty)
  }

  @Test func aRecordCollectsFromParallelWork() async throws {
    let test = try TestLogs()
    let telemetry = test.telemetry
    #expect(telemetry.record == nil)
    await telemetry.withRecord { record in
      await withTaskGroup(of: Void.self) { group in
        for index in 1...100 {
          group.addTask {
            telemetry.record?.add(to: "queries")
            telemetry.record?.max(Double(index), for: "slowest")
          }
        }
      }
      record.max(.nan, for: "slowest")
      record.set("outcome", "failure")
      telemetry.emit(record, as: "o11y.request.summary", attributes: ["outcome": "success"])
    }
    #expect(try test.last().attributes == ["queries": 100, "slowest": 100.0, "outcome": "success"])
  }

  @Test func aCountStopsAtItsLimit() {
    let record = Telemetry.Record()
    record.set("n", .int(.max))
    record.add(to: "n")
    record.set("m", .int(.min))
    record.add(-1, to: "m")
    #expect(record.snapshot == ["n": .int(.max), "m": .int(.min)])
  }
}

@Suite struct JSONLineTests {
  private func line(
    _ attributes: [String: AttributeValue], message: String = "m", event: String? = nil,
    span: Telemetry.SpanContext? = nil
  ) -> String {
    let record = Telemetry.LogRecord(
      nanoseconds: 1_000_000_000, level: .warning, message: message, eventName: event, spanContext: span,
      attributes: attributes,
      logger: nil, source: nil)
    return String(decoding: record.jsonLine, as: UTF8.self)
  }

  /// What Go's `log/slog` writes for the same record.
  @Test func matchesGo() {
    let message = "a <b> & \u{2028} \u{01} \u{e9} \"q\" \\ \u{7f} \u{8}\u{c}"
    let attributes: [String: AttributeValue] = [
      "b": true, "big": 1e21, "bytes": .bytes([1, 2, 255]), "e": [], "f": 1.5, "k": "v", "list": ["a", 1],
      "m": ["z": 1, "a": 1.0], "n": -1, "small": 1e-7, "whole": 3.0,
    ]
    let want =
      #"{"time":"1970-01-01T00:00:01Z","level":"WARN","msg":"a <b> & \u2028 \u0001 "# + "\u{e9}" + #" \"q\" \\ "#
      + "\u{7f}" + #" \u0008\u000c","b":true,"big":1e+21,"bytes":"AQL/","e":[],"f":1.5,"k":"v","list":["a",1],"#
      + #""m":{"a":1,"z":1},"n":-1,"small":1e-7,"whole":3}"# + "\n"
    #expect(line(attributes, message: message).utf8.elementsEqual(want.utf8))
  }

  @Test func namesTheSpanAndTheEventFirst() throws {
    let span = Telemetry.SpanContext(traceID: .init(high: 1, low: 2), spanID: .init(value: 3))
    #expect(
      line(["a": 1], message: "e", event: "e", span: span).hasSuffix(
        #""msg":"e","trace_id":"00000000000000010000000000000002","span_id":"0000000000000003","event.name":"e","a":1}"#
          + "\n"))
  }

  @Test(arguments: [
    (0, "1970-01-01T00:00:00Z"), (951_782_400, "2000-02-29T00:00:00Z"), (1_766_824_496.125, "2025-12-27T08:34:56.125Z"),
    (4_107_542_399, "2100-02-28T23:59:59Z"), (4_107_542_400, "2100-03-01T00:00:00Z"),
  ])
  func writesTheTime(_ seconds: Double, _ want: String) {
    #expect(Telemetry.LogRecord.timestamp(nanoseconds(Date(timeIntervalSince1970: seconds))) == want)
  }

  @Test func keepsEveryNanosecond() {
    #expect(Telemetry.LogRecord.timestamp(1_766_824_496_123_456_789) == "2025-12-27T08:34:56.123456789Z")
    #expect(nanoseconds(Date(timeIntervalSince1970: -5)) == 0 && nanoseconds(.distantFuture) == .max)
  }

  @Test(arguments: [
    (0.0, "0"), (-0.0, "-0"), (123_456_789, "123456789"), (1e20, "100000000000000000000"), (0.000001, "0.000001"),
    (0.0000015, "0.0000015"), (1.5e-10, "1.5e-10"), (-2.5e30, "-2.5e+30"), (1e100, "1e+100"),
  ])
  func writesNumbersAsGoDoes(_ value: Double, _ want: String) {
    #expect(goJSONFloat(value) == want)
  }

  @Test func writesWhatJSONHasNoNumberFor() {
    #expect(line(["a": .double(.nan), "b": .double(-.infinity)]).hasSuffix(#","a":"NaN","b":"-Inf"}"# + "\n"))
  }
}
