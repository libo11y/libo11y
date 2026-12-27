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
    #expect(attributes["error.type"] == "Libo11yTests.Broken")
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

  /// The exporters send where a record comes from, and that counts like every other attribute.
  @Test func theSourceIsWithinTheLimits() throws {
    let test = try TestLogs {
      $0.logs.limits = LogLimits([
        "OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT": "2", "OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT": "3",
      ])
    }
    test.telemetry.logger(label: "x").info("m", metadata: ["a": "12345"], file: "App/a.swift", function: "f()", line: 7)
    let exported = try #require(test.exported.items.first)
    #expect(exported.attributes == ["a": "123", "code.file.path": "App"] && exported.droppedAttributeCount == 2)
    #expect(try test.last().attributes == ["a": "12345"], "a sink gets neither")
  }

  /// swift-log takes any line number.
  @Test func noLineNumberStopsTheProgram() throws {
    let test = try TestLogs()
    let logger = test.telemetry.logger(label: "x")
    for line in [0, 7, UInt.max] { logger.info("m", file: "a", function: "f", line: line) }
    #expect(test.exported.items.map { $0.attributes["code.line.number"] } == [0, 7, nil])
    #expect(!OTLPRequest.logs(test.exported.items, .empty).isEmpty)
  }

  @Test func saysWhereMetadataIsCut() {
    /// What is inside `count` arrays.
    func inside(_ value: AttributeValue, _ count: Int) -> AttributeValue {
      (0..<count).reduce(value) { value, _ in if case .array(let elements) = value { elements.first ?? 0 } else { 0 } }
    }
    let deep = (0..<40).reduce(Logger.MetadataValue.string("x")) { value, _ in .array([value]) }
    #expect(inside(AttributeValue(metadata: deep), 32) == ["truncated"])
    let maps = AttributeValue(metadata: .array([.array(.init(repeating: "x", count: 1 << 18)), ["k": "v"], "text"]))
    guard case .array(let elements) = maps else { return #expect(Bool(false)) }
    #expect(elements.count == 3 && elements[1] == "truncated" && elements[2] == "text")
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

  @Test func theReplacerSavesNoReservedKeyAndStarvesNoOther() throws {
    let calls = Lock(0)
    let test = try TestLogs {
      $0.logs.replace = { attribute in
        if attribute.path == ["a"] { calls.withLock { $0 += 1 } }
        var attribute = attribute
        if attribute.key == "trace_id" { attribute.key = "forged" }
        if attribute.key == "empty" { attribute.key = "" }
        return attribute
      }
    }
    let large = Dictionary(uniqueKeysWithValues: (0..<3_000).map { ("k\($0)", AttributeValue.int($0)) })
    test.telemetry.event("e", attributes: ["trace_id": "x", "a": .map(large), "m": ["empty": 1, "b": 2], "z": 1])
    let attributes = try test.last().attributes
    #expect(attributes["forged"] == nil && attributes["m"] == ["b": 2] && attributes["z"] == 1)
    // The map itself takes one of the 2,048.
    #expect(calls.withLock { $0 } == 2_047)
  }

  /// A value has the same token through a logger and as an attribute, wherever it is and whatever its size.
  @Test func aValueHasOneToken() throws {
    let policy = try SensitivityPolicy(mode: .hash(key: PIIHashKey([UInt8](repeating: 7, count: 32))))
    let test = try TestLogs { $0.policy = policy }
    func compare(_ key: String, _ metadata: Logger.MetadataValue, _ value: AttributeValue) throws {
      test.telemetry.logger(label: "x").info("m", metadata: [key: metadata])
      let logged = try test.last().attributes
      test.telemetry.event("e", attributes: [key: value])
      #expect(try logged[key] != nil && test.last().attributes == logged)
    }
    for depth in [15, 16, 17, 18, 40] {
      for isMap in [false, true] {
        var (metadata, value): (Logger.MetadataValue, AttributeValue) = isMap ? ([:], [:]) : ([], [])
        for _ in 0..<depth { (metadata, value) = (.array([metadata]), [value]) }
        try compare("host.ip", metadata, value)
        try compare("host", [["ip": metadata]], [["ip": value]])
        // The deepest place where the policy still finds the key.
        let around = 15
        var (outer, outerValue): (Logger.MetadataValue, AttributeValue) = (["ip": metadata], ["ip": value])
        for _ in 0..<around { (outer, outerValue) = (.array([outer]), [outerValue]) }
        try compare("host", outer, outerValue)
      }
    }
    let count = 70_000
    try compare("host.ip", .array(.init(repeating: "x", count: count)), .array(.init(repeating: "x", count: count)))
    try compare(
      "host", .array(.init(repeating: "x", count: count) + [["ip": ["y"]]]),
      .array(.init(repeating: "x", count: count) + [["ip": ["y"]]]))
  }

  @Test func countsWhatIsTooLargeForTheReplacer() throws {
    let test = try TestLogs { $0.logs.replace = { $0.key == "drop" ? nil : $0 } }
    var deep: AttributeValue = 1
    for _ in 0..<17 { deep = ["k": deep] }
    test.telemetry.event("e", attributes: ["deep": deep, "drop": 1, "m": ["drop": 1], "a": 1])
    let record = try #require(test.exported.items.last)
    #expect(record.attributes == ["a": 1] && record.droppedAttributeCount == 1)
  }

  @Test func theReplacerLeavesNoEmptyMap() throws {
    let test = try TestLogs { $0.logs.replace = { $0.key == "drop" ? nil : $0 } }
    var deep: AttributeValue = 1
    for _ in 0..<17 { deep = ["k": deep] }
    test.telemetry.event(
      "e", attributes: ["emptied": ["m": ["drop": 1]], "deep": deep, "unnamed": ["": ["a": 1]], "empty": [:], "a": 1])
    #expect(try test.last().attributes == ["empty": [:], "a": 1])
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
    #expect(throws: Broken.self) {
      try test.telemetry.write(.info, "m", [:], eventName: nil, test.telemetry.currentPermission)
    }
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

  @Test func aGeneralLimitCountsWithoutItsOwn() {
    let general = ["OTEL_ATTRIBUTE_COUNT_LIMIT": "2", "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT": "4"]
    var limits = LogLimits(general)
    #expect(limits.attributeCount == 2 && limits.attributeValueLength == 4)
    limits = LogLimits(general.merging(["OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT": "9"]) { _, new in new })
    #expect(limits.attributeCount == 9 && limits.attributeValueLength == 4)
    limits = LogLimits(general.merging(["OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT": "many"]) { _, new in new })
    #expect(limits.attributeCount == 2, "text that is no number counts as not set")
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

  @Test func aRecordEndsWithItsGrant() throws {
    let gate = RecordingGate.closed()
    let test = try TestLogs { $0.gate = gate }
    let pending = test.telemetry.withRecord { $0 }
    gate.open()
    let old = test.telemetry.withRecord { $0 }
    old.set("a", 1)
    test.telemetry.stopRecording()
    gate.open()
    pending.emit(as: "pending")
    old.emit(as: "old", attributes: ["b": 2])
    #expect(test.records.isEmpty && test.exported.items.isEmpty)
  }

  /// Its text closes the gate and opens it again.
  private struct Reopening: CustomStringConvertible, Sendable {
    let gate: RecordingGate
    var description: String {
      gate.close()
      gate.open()
      return "x"
    }
  }

  @Test func aLogTakesItsPermissionBeforeItsMetadata() throws {
    let gate = RecordingGate.closed()
    let test = try TestLogs { $0.gate = gate }
    let logger = test.telemetry.logger(label: "x")
    // The first starts while the gate is closed, and the second under a grant that ends meanwhile.
    for _ in 0..<2 {
      logger.info("m", metadata: ["a": .stringConvertible(Reopening(gate: gate)), "host.ip": "1"])
      gate.open()
    }
    #expect(test.records.isEmpty && test.telemetry.violations.totals.isEmpty)
    test.telemetry.event("e", attributes: ["host.ip": "1"])
    let pii = ViolationCounter.Key(signal: .logs, rule: "pii_attribute")
    #expect(test.telemetry.violations.totals == [pii: 1])
    gate.close()
    #expect(test.telemetry.violations.totals.isEmpty)
    gate.open()
    test.telemetry.event("e", attributes: ["host.ip": "1"])
    #expect(test.telemetry.violations.totals == [pii: 1], "a new grant counts from zero")
    test.telemetry.stopRecording()
    #expect(test.telemetry.violations.totals.isEmpty)
  }

  @Test func aGrantThatEndsInTheReplacerStoresNothing() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let test = try TestLogs {
      $0.gate = gate
      $0.logs.replace = { attribute in
        gate.close()
        gate.open()
        return attribute
      }
    }
    test.telemetry.event("e", attributes: ["host.ip": "1"])
    #expect(test.records.isEmpty && test.exported.items.isEmpty && test.telemetry.violations.totals.isEmpty)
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
      record.emit(as: "o11y.request.summary", attributes: ["outcome": "success"])
    }
    #expect(try test.last().attributes == ["queries": 100, "slowest": 100.0, "outcome": "success"])
  }

  @Test func aCountStopsAtItsLimit() throws {
    let record = try TestLogs().telemetry.withRecord { $0 }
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

@Suite(.serialized) struct LineWriterTests {
  private func pipe() throws -> (read: Int32, write: Int32) {
    var ends: [Int32] = [0, 0]
    #if canImport(Darwin)
      try #require(Darwin.pipe(&ends) == 0)
    #else
      try #require(Glibc.pipe(&ends) == 0)
    #endif
    return (ends[0], ends[1])
  }

  /// The signal would stop the whole test run.
  @Test func aClosedPipeGivesAnError() throws {
    let handler = signal(SIGPIPE, SIG_DFL)
    defer { signal(SIGPIPE, handler) }
    let ends = try pipe()
    close(ends.read)
    defer { close(ends.write) }
    for _ in 0..<2 {
      let error = #expect(throws: LineWriter.Failure.self) { try LineWriter(ends.write).write(Array("x\n".utf8)) }
      #expect(error?.code == EPIPE)
    }
  }

  /// Reads `count` bytes.
  private func receive(_ count: Int, from descriptor: Int32) throws -> [UInt8] {
    var received: [UInt8] = []
    var buffer = [UInt8](repeating: 0, count: 1 << 16)
    while received.count < count {
      var ready = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
      try #require(poll(&ready, 1, 10_000) > 0)
      let length = read(descriptor, &buffer, min(buffer.count, count - received.count))
      try #require(length > 0)
      received += buffer.prefix(length)
    }
    return received
  }

  @Test func aPipeThatNobodyReadsHoldsAThreadOnce() throws {
    let ends = try pipe()
    let writer = LineWriter(ends.write)
    let long = [UInt8](repeating: UInt8(ascii: "x"), count: 1_000_000) + [UInt8(ascii: "\n")]
    let start = Clock.monotonic()
    try writer.write(long)
    let first = Clock.monotonic()
    #expect(first - start >= 100_000_000 && first - start < 2_000_000_000)
    var expected = long
    for index in 0..<20 {
      let line = Array("\(index)\n".utf8)
      try writer.write(line)
      expected += line
    }
    // There is room for one more long line only when somebody reads.
    for _ in 0..<20 { #expect(throws: LineWriter.Failure.self) { try writer.write(long) } }
    #expect(Clock.monotonic() - first < 1_000_000_000, "later lines do not wait")

    // Somebody reads again, and gets every line that was not left out.
    #expect(try receive(expected.count, from: ends.read) == expected)
    writer.queue.sync {}
    try writer.write(Array("after\n".utf8))
    #expect(try receive(6, from: ends.read) == Array("after\n".utf8))
    close(ends.read)
    close(ends.write)
  }

  /// The reader goes away while a long line is on its way, which sends the signal although a part was written.
  @Test func aPipeThatClosesDuringALineGivesAnError() throws {
    let handler = signal(SIGPIPE, SIG_DFL)
    defer { signal(SIGPIPE, handler) }
    let ends = try pipe()
    let writer = LineWriter(ends.write)
    try writer.write([UInt8](repeating: 1, count: 1_000_000))
    close(ends.read)
    writer.queue.sync {}
    let error = #expect(throws: LineWriter.Failure.self) { try writer.write([1]) }
    #expect(error?.code == EPIPE)
    close(ends.write)
  }

  /// Two writers of one pipe, as when standard output and standard error go to the same place.
  /// Nobody reads yet, so all lines together must fit the backlog: a machine with few cores starts some of them
  /// late, when the writer is already behind.
  @Test func twoWritersOfOnePipeHoldNoThreadAndMixNoLine() throws {
    let ends = try pipe()
    let copy = dup(ends.write)
    let first = LineWriter(ends.write)
    let writers = [first, LineWriter(copy, besides: first)]
    let start = Clock.monotonic()
    DispatchQueue.concurrentPerform(iterations: 8) { index in
      let letter = UInt8(ascii: "a") + UInt8(index)
      let line = [UInt8](repeating: letter, count: 100_000) + [UInt8(ascii: "\n")]
      #expect(throws: Never.self) { try writers[index % 2].write(line) }
    }
    #expect(Clock.monotonic() - start < 2_000_000_000)
    let lines = try receive(8 * 100_001, from: ends.read).split(separator: UInt8(ascii: "\n"))
    #expect(lines.count == 8 && lines.allSatisfy { $0.count == 100_000 && Set($0).count == 1 })
    for writer in writers { writer.queue.sync {} }
    for descriptor in [ends.read, ends.write, copy] { close(descriptor) }
  }

  /// After a pause the reader comes back slowly. Only the first caller waits, whatever is still ahead.
  @Test func aSlowReaderHoldsAThreadOnce() throws {
    let ends = try pipe()
    let writer = LineWriter(ends.write)
    let line = [UInt8](repeating: UInt8(ascii: "x"), count: 9_999) + [UInt8(ascii: "\n")]
    try writer.write([UInt8](repeating: 1, count: 200_000))
    // It would wait far longer than a busy machine takes for a call.
    let copy = dup(ends.write)
    let patient = LineWriter(copy, besides: writer, patience: .seconds(5))
    for _ in 0..<50 { try patient.write(line) }
    var slowCalls = 0
    for _ in 0..<30 {
      // This makes room for a line or two, with many still waiting.
      _ = try receive(12_000, from: ends.read)
      usleep(2_000)
      let start = Clock.monotonic()
      try patient.write([1])
      if Clock.monotonic() - start >= 4_000_000_000 { slowCalls += 1 }
    }
    #expect(slowCalls == 0)
    _ = try receive(200_000 + 50 * 10_000 + 30 - 30 * 12_000, from: ends.read)
    writer.queue.sync {}
    for descriptor in [ends.read, ends.write, copy] { close(descriptor) }
  }

  /// A pause of the reader costs some lines at most. After it the program goes at the speed of the reader.
  @Test func linesAreNoLongerLostWhenSomebodyReadsAgain() throws {
    let ends = try pipe()
    let writer = LineWriter(ends.write)
    let isRunning = Lock(true)
    /// How many lines in a row were not lost, and whether one ever was.
    let state = Lock((kept: 0, hasLost: false))
    let senders = DispatchGroup()
    for _ in 0..<2 {
      DispatchQueue.global().async(group: senders) {
        let line = [UInt8](repeating: 1, count: 1_000)
        while isRunning.withLock({ $0 }) {
          let isLost = (try? writer.write(line)) == nil
          state.withLock { $0 = isLost ? (0, true) : ($0.kept + 1, $0.hasLost) }
        }
      }
    }
    let deadline = Clock.monotonic() + 30_000_000_000
    // The backlog fills, because nobody reads.
    while !state.withLock({ $0.hasLost }) {
      try #require(Clock.monotonic() < deadline)
      usleep(10_000)
    }
    // More than the backlog holds, so the lines cannot all come from room that was there before. A machine that
    // is busy for 100 ms can cost lines at any time, and then the count starts again.
    while state.withLock({ $0.kept < 3_000 }) {
      try #require(Clock.monotonic() < deadline)
      _ = try receive(20_000, from: ends.read)
      usleep(1_000)
    }
    isRunning.withLock { $0 = false }
    var buffer = [UInt8](repeating: 0, count: 1 << 16)
    _ = fcntl(ends.read, F_SETFL, fcntl(ends.read, F_GETFL) | O_NONBLOCK)
    let isDone = Lock(false)
    DispatchQueue.global().async {
      senders.wait()
      writer.queue.sync {}
      isDone.withLock { $0 = true }
    }
    while !isDone.withLock({ $0 }) { _ = recv(ends.read, &buffer) }
    close(ends.read)
    close(ends.write)
  }

  /// A caller that waits for room goes on when there is some, and not when its time is over.
  @Test func aCallerGoesOnAsSoonAsThereIsRoom() throws {
    let ends = try pipe()
    let writer = LineWriter(ends.write)
    let size = 1_000_000
    try writer.write([UInt8](repeating: 1, count: size))
    // Reading once shows that somebody reads. The backlog is still far too large for another long line.
    _ = try receive(100_000, from: ends.read)
    let read = ends.read
    let copy = dup(ends.write)
    let patient = LineWriter(copy, besides: writer, patience: .seconds(20))
    let reader = DispatchGroup()
    DispatchQueue.global().async(group: reader) {
      usleep(20_000)
      _ = try? receive(2 * size - 100_000, from: read)
    }
    let start = Clock.monotonic()
    try patient.write([UInt8](repeating: 1, count: size))
    #expect(Clock.monotonic() - start < 15_000_000_000)
    reader.wait()
    writer.queue.sync {}
    for descriptor in [ends.read, ends.write, copy] { close(descriptor) }
  }

  private func recv(_ descriptor: Int32, _ buffer: inout [UInt8]) -> Int { read(descriptor, &buffer, buffer.count) }

  /// Two writers of one pipe are stuck together, so the report of a lost line does not wait once more.
  @Test func theSecondWriterKnowsThatThePipeIsStuck() throws {
    let ends = try pipe()
    let copy = dup(ends.write)
    let first = LineWriter(ends.write)
    let second = LineWriter(copy, besides: first, patience: .seconds(5))
    try first.write([UInt8](repeating: 1, count: 200_000))
    let start = Clock.monotonic()
    try second.write([1])
    #expect(Clock.monotonic() - start < 4_000_000_000)
    _ = try receive(200_001, from: ends.read)
    first.queue.sync {}
    for descriptor in [ends.read, ends.write, copy] { close(descriptor) }
  }

  /// A pipe that does not block says that it is full, and the writer tries again later.
  @Test func aLineThatIsTriedAgainEndsWithItsGrant() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let ends = try pipe()
    _ = fcntl(ends.write, F_SETFL, fcntl(ends.write, F_GETFL) | O_NONBLOCK)
    var filled = 0
    while true {
      let count = [UInt8](repeating: 1, count: 4096).withUnsafeBytes { write(ends.write, $0.baseAddress, $0.count) }
      guard count > 0 else { break }
      filled += count
    }
    let writer = LineWriter(ends.write)
    try writer.write(Array("old\n".utf8), gate.token)
    gate.close()
    _ = try receive(filled, from: ends.read)
    writer.queue.sync {}
    try writer.write(Array("new\n".utf8))
    #expect(try receive(4, from: ends.read) == Array("new\n".utf8))
    close(ends.read)
    close(ends.write)
  }

  /// The second writer ends the line that the first one could not.
  @Test func aBrokenLineEndsBeforeTheOtherWritersLine() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let ends = try pipe()
    _ = fcntl(ends.write, F_SETFL, fcntl(ends.write, F_GETFL) | O_NONBLOCK)
    let copy = dup(ends.write)
    let first = LineWriter(ends.write)
    let second = LineWriter(copy, besides: first)
    try first.write([UInt8](repeating: 1, count: 1_000_000), gate.token)
    gate.close()
    // The writer gets on after the first of these, and finds that its grant has ended.
    var buffer = [UInt8](repeating: 0, count: 1 << 20)
    #expect(read(ends.read, &buffer, buffer.count) > 0)
    first.queue.sync {}
    _ = fcntl(ends.read, F_SETFL, fcntl(ends.read, F_GETFL) | O_NONBLOCK)
    while read(ends.read, &buffer, buffer.count) > 0 {}
    try second.write(Array("b\n".utf8))
    #expect(try receive(3, from: ends.read) == Array("\nb\n".utf8))
    for descriptor in [ends.read, ends.write, copy] { close(descriptor) }
  }

  /// The limit is for lines that nobody waits for.
  @Test func longLinesAtOnceAllArriveWhenSomebodyReads() throws {
    let ends = try pipe()
    let writer = LineWriter(ends.write, patience: .seconds(60))
    writer.queue.suspend()
    let (sent, failures) = (DispatchGroup(), Lock(0))
    for _ in 0..<4 {
      DispatchQueue.global().async(group: sent) {
        do { try writer.write([UInt8](repeating: 1, count: 600_000)) } catch { failures.withLock { $0 += 1 } }
      }
    }
    usleep(20_000)
    writer.queue.resume()
    _ = try receive(4 * 600_000, from: ends.read)
    sent.wait()
    #expect(failures.withLock { $0 } == 0)
    writer.queue.sync {}
    close(ends.read)
    close(ends.write)
  }

  @Test func aLineThatWaitsEndsWithItsGrant() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let ends = try pipe()
    let writer = LineWriter(ends.write)
    writer.queue.suspend()
    try writer.write(Array("old\n".utf8), gate.token)
    gate.close()
    gate.open()
    try writer.write(Array("new\n".utf8), gate.token)
    writer.queue.resume()
    #expect(try receive(4, from: ends.read) == Array("new\n".utf8))
    writer.queue.sync {}
    close(ends.read)
    close(ends.write)
  }

  /// Nobody waits for the line any more, so its loss goes to the error handler, once.
  @Test func reportsALineThatIsLostLater() throws {
    let handler = signal(SIGPIPE, SIG_DFL)
    defer { signal(SIGPIPE, handler) }
    let ends = try pipe()
    let writer = LineWriter(ends.write)
    let errors = Lock<[Int32?]>([])
    let isReported = DispatchSemaphore(value: 0)
    let report: @Sendable (any Error) -> Void = { error in
      errors.withLock { $0.append((error as? LineWriter.Failure)?.code) }
      isReported.signal()
    }
    for _ in 0..<2 { try writer.write([UInt8](repeating: 1, count: 200_000), reportLate: report) }
    close(ends.read)
    for _ in 0..<2 { #expect(isReported.wait(timeout: .now() + 10) == .success) }
    #expect(throws: LineWriter.Failure.self) { try writer.write([1], reportLate: report) }
    writer.queue.sync {}
    #expect(errors.withLock { $0 } == [EPIPE, EPIPE])
    close(ends.write)
  }
}
