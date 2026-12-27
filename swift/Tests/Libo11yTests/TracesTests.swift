import Dispatch
import Foundation
import Testing

@testable import Libo11y
@testable import Libo11yPolicy

/// A handle that keeps its spans in memory.
struct TestTelemetry {
  let telemetry: Telemetry
  let spans = MemoryProcessor<SpanData>()

  init(_ change: (inout Telemetry.Parts) -> Void = { _ in }) throws {
    var parts = Telemetry.Parts(policy: try SensitivityPolicy(mode: .drop))
    parts.spanProcessors = [spans]
    change(&parts)
    telemetry = Telemetry(parts)
  }

  func span(_ name: String) throws -> SpanData { try #require(spans.items.first { $0.name == name }) }
}

private struct Broken: Error, CustomStringConvertible { let description = "broken" }

@Suite struct SpanTests {
  @Test func nestsSpans() async throws {
    let test = try TestTelemetry()
    let telemetry = test.telemetry
    #expect(telemetry.activeSpan == nil)
    let result = await telemetry.withSpan("outer", kind: .server, attributes: ["a": 1]) { outer in
      telemetry.withSpan("inner") { #expect(telemetry.activeSpan === $0) }
      #expect(telemetry.activeSpan === outer)
      await Task.yield()
      return "done"
    }
    #expect(result == "done" && telemetry.activeSpan == nil)
    let (outer, inner) = (try test.span("outer"), try test.span("inner"))
    #expect(outer.parent == nil && outer.kind == .server && outer.attributes == ["a": 1])
    #expect(inner.parent == outer.context && inner.context.traceID == outer.context.traceID)
    #expect(outer.startTime <= inner.startTime && inner.endTime <= outer.endTime)
  }

  /// Each reading of the time of day has an error of its own, and the thread can pause between two readings.
  @Test func aSpanLiesInsideItsParent() throws {
    let test = try TestTelemetry()
    for _ in 0..<2_000 {
      test.telemetry.withSpan("outer") { outer in
        test.telemetry.withSpan("inner") { inner in
          inner.addEvent("e")
          #expect(inner.clock?.start == outer.clock?.start)
          test.telemetry.startSpan("stored").end()
        }
      }
    }
    let outers = Dictionary(uniqueKeysWithValues: test.spans.items.map { ($0.context.spanID, $0) })
    for span in test.spans.items {
      #expect(span.startTime <= span.endTime && span.events.allSatisfy { $0.time <= span.endTime })
      guard let parent = span.parent.flatMap({ outers[$0.spanID] }) else { continue }
      #expect(parent.startTime <= span.startTime && span.endTime <= parent.endTime)
    }
  }

  @Test func aStoredSpanIsNotActive() throws {
    let test = try TestTelemetry()
    let root = test.telemetry.startSpan("root", at: Date(timeIntervalSince1970: 10))
    #expect(test.telemetry.activeSpan == nil && root.isRecording)
    let child = test.telemetry.startSpan("child", parent: .context(try #require(root.context)))
    child.end()
    child.end()
    child.setAttribute("late", 1)
    root.end(at: Date(timeIntervalSince1970: 12))
    #expect(!root.isRecording)
    #expect(test.spans.items.map(\.name) == ["child", "root"])
    #expect(try test.span("child").attributes.isEmpty && test.span("child").parent == root.context)
    #expect(try test.span("root").endTime == 12_000_000_000)
  }

  @Test func givenTimesNeverStopTheProgram() throws {
    let test = try TestTelemetry()
    for (name, start) in [
      ("future", Date.distantFuture), ("past", .distantPast), ("nan", Date(timeIntervalSince1970: .nan)),
    ] {
      let span = test.telemetry.startSpan(name, at: start)
      span.addEvent("e")
      span.end()
      #expect(try test.span(name).endTime >= test.span(name).startTime)
    }
    let before = Clock.now()
    let span = test.telemetry.startSpan("late", at: Date(timeIntervalSinceNow: -60))
    span.addEvent("e")
    span.end()
    let late = try test.span("late")
    #expect(late.endTime >= before && late.endTime - late.startTime > 59_000_000_000)
    #expect(
      late.events[0].time <= late.endTime && nanoseconds(Date(timeIntervalSince1970: 9e9)) == 9_000_000_000_000_000_000)
  }

  @Test func recordsErrors() async throws {
    let test = try TestTelemetry()
    #expect(throws: Broken.self) { try test.telemetry.withSpan("a") { _ in throw Broken() } }
    await #expect(throws: CancellationError.self) {
      try await test.telemetry.withSpan("b") { _ in
        await Task.yield()
        throw CancellationError()
      }
    }
    let failed = try test.span("a")
    #expect(failed.status == .error())
    #expect(failed.events.map(\.name) == ["exception"])
    #expect(failed.events[0].attributes["exception.message"] == "broken")
    #expect(try test.span("b").status == .unset && test.span("b").events.count == 1)
  }

  @Test func anErrorKeepsTheStatusThatTheBodySet() throws {
    let test = try TestTelemetry()
    #expect(throws: Broken.self) {
      try test.telemetry.withSpan("a") { span in
        span.setStatus(.error("card declined"))
        throw Broken()
      }
    }
    #expect(try test.span("a").status == .error("card declined"))
    // Swift's own name for this type has an address in it.
    #expect(try test.span("a").events[0].attributes["exception.type"] == "Libo11yTests.Broken")
  }

  @Test func limitsTheLengthOfEveryValue() throws {
    let test = try TestTelemetry { $0.spanLimits = SpanLimits(["OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT": "2"]) }
    let other = try #require(test.telemetry.startSpan("other").context)
    let long: [String: AttributeValue] = ["a": ["k": "long", "b": .bytes([1, 2, 3]), "n": 12345]]
    let short: [String: AttributeValue] = ["a": ["k": "lo", "b": .bytes([1, 2]), "n": 12345]]
    test.telemetry.withSpan("a", attributes: long, links: [.init(to: other, attributes: long)]) {
      $0.addEvent("e", attributes: long)
    }
    let span = try test.span("a")
    #expect(span.attributes == short && span.events[0].attributes == short && span.links[0].attributes == short)
  }

  /// A value can nest deeper than a thread has room for.
  @Test func boundsHowDeepAValueNests() throws {
    var deep = AttributeValue.string("long")
    for _ in 0..<500 { deep = [deep] }
    var wide = AttributeValue.string("long")
    // Each level holds the one below twice, so the whole has 2^30 values.
    for _ in 0..<30 { wide = [wide, wide] }
    let test = try TestTelemetry { $0.spanLimits.attributeValueLength = 2 }
    let other = try #require(test.telemetry.startSpan("other").context)
    let attributes: [String: AttributeValue] = ["deep": deep, "wide": wide, "m": ["a": deep, "b": "long"], "x": 1]
    test.telemetry.withSpan("a", attributes: attributes, links: [.init(to: other, attributes: attributes)]) {
      $0.addEvent("e", attributes: attributes)
    }
    let span = try test.span("a")
    for (kept, dropped) in [
      (span.attributes, span.droppedAttributeCount),
      (span.events[0].attributes, span.events[0].droppedAttributeCount),
      (span.links[0].attributes, span.links[0].droppedAttributeCount),
    ] {
      #expect(kept == ["m": ["b": "lo"], "x": 1] && dropped == 2)
    }
  }

  /// The same value has the same token on every signal, whatever the limits are.
  @Test(arguments: [4, 43, 44, 1000]) func aLimitDoesNotChangeAToken(_ limit: Int) throws {
    let mode = PIIMode.hash(key: PIIHashKey([UInt8](repeating: 7, count: 32)))
    let variables = ["OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT": "\(limit)"]
    let logs = MemoryProcessor<Telemetry.LogRecord>()
    let policy = try SensitivityPolicy(mode: mode)
    let test = try TestTelemetry {
      $0.policy = policy
      $0.spanLimits = SpanLimits(variables)
      $0.logs.limits = LogLimits(variables)
      $0.logs.processors = [logs]
    }
    let address: [String: AttributeValue] = ["host.ip": "192.168.0.1"]
    var resource = address
    _ = test.telemetry.policy.apply(to: &resource)
    test.telemetry.withSpan("a", attributes: address) { _ in }
    test.telemetry.event("e", attributes: ["host.ip": "192.168.0.1", "host": ["ip": "192.168.0.1"]])
    let (span, log) = (try test.span("a"), try #require(logs.items.first))
    if limit >= 44 {
      #expect(span.attributes == resource && log.attributes["host.ip"] == resource["host.ip"])
      #expect(log.attributes["host"] == .map(["ip": resource["host.ip"] ?? ""]))
    } else {
      #expect(span.attributes.isEmpty && span.droppedAttributeCount == 1)
      #expect(log.attributes.isEmpty && log.droppedAttributeCount == 2)
    }
  }

  @Test func anOkStatusIsFinal() throws {
    let test = try TestTelemetry()
    test.telemetry.withSpan("a") { span in
      span.setStatus(.error("x"))
      span.setStatus(.unset)
      span.setStatus(.ok)
      span.setStatus(.error("y"))
    }
    #expect(try test.span("a").status == .ok)
  }

  @Test func keepsItsLimits() throws {
    let test = try TestTelemetry {
      $0.spanLimits = SpanLimits([
        "OTEL_ATTRIBUTE_COUNT_LIMIT": "2", "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT": "3", "OTEL_SPAN_EVENT_COUNT_LIMIT": "2",
        "OTEL_SPAN_LINK_COUNT_LIMIT": "0", "OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT": "1",
        "OTEL_LINK_ATTRIBUTE_COUNT_LIMIT": "x",
      ])
    }
    test.telemetry.withSpan("a", attributes: ["b": "caf\u{e9}s", "a": ["long text", 1], "c": 3, "": 0]) { span in
      span.setAttribute("a", "\u{1F600}\u{1F600}\u{1F600}\u{1F600}")
      span.setAttribute("d", 4)
      for name in ["1", "2", "3"] { span.addEvent(name, attributes: ["y": 1, "x": 2]) }
      if let context = span.context { span.addLink(.init(to: context)) }
    }
    let span = try test.span("a")
    #expect(span.attributes == ["a": "\u{1F600}\u{1F600}\u{1F600}", "b": "caf"] && span.droppedAttributeCount == 3)
    #expect(span.events.map(\.name) == ["2", "3"] && span.droppedEventCount == 1)
    #expect(span.events[0].attributes == ["x": 2] && span.events[0].droppedAttributeCount == 1)
    #expect(span.links.isEmpty && span.droppedLinkCount == 1)
    #expect(SpanLimits(["OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT": "-1"]).attributeCount == .max)
    #expect(SpanLimits(["OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT": "x"]) == SpanLimits())
  }

  @Test func appliesThePolicyEverywhere() throws {
    let test = try TestTelemetry()
    let other = try #require(test.telemetry.startSpan("other").context)
    test.telemetry.withSpan("a", attributes: ["host.ip": "10.0.0.1", "x": 1]) { span in
      span.addEvent("e", attributes: ["http.request.header.authorization": "Bearer x", "x": 1])
      span.addLink(.init(to: other, attributes: ["host.ip": "10.0.0.1", "x": 1]))
    }
    let span = try test.span("a")
    #expect(span.attributes == ["x": 1] && span.events[0].attributes == ["x": 1])
    #expect(span.links[0].attributes == ["x": 1])
    let totals = test.telemetry.violations.totals
    #expect(totals[.init(signal: .traces, rule: "pii_attribute")] == 2)
    #expect(totals[.init(signal: .traces, rule: "secret_attribute")] == 1)
  }
}

@Suite struct SamplerTests {
  private let low = Telemetry.TraceID(high: 1, low: 1)
  private let high = Telemetry.TraceID(high: 1, low: .max)

  @Test func followsTheParent() {
    let sampler = SamplingRule(.parentBased(root: .alwaysOff))
    let sampled = Telemetry.SpanContext(traceID: low, spanID: .random(), flags: 1)
    #expect(sampler.samples(low, parent: sampled) && !sampler.samples(low, parent: nil))
    let unsampled = Telemetry.SpanContext(traceID: low, spanID: .random())
    #expect(!SamplingRule(.parentBased(root: .alwaysOn)).samples(low, parent: unsampled))
    #expect(SamplingRule(.alwaysOn).samples(high, parent: unsampled))
  }

  @Test func picksAShareOfTheTraces() {
    #expect(SamplingRule(.parentBased(root: .ratio(0.5))).samples(low, parent: nil))
    #expect(!SamplingRule(.ratio(0.5)).samples(high, parent: nil))
    for (ratio, samples) in [(0.0, false), (-1, false), (.nan, false), (1, true), (2, true), (0.999_999_999, false)] {
      #expect(SamplingRule(.ratio(ratio)).samples(high, parent: nil) == samples, "\(ratio)")
    }
  }

  @Test(
    arguments: [
      (nil, nil, "ParentBased{root:AlwaysOnSampler", 0), ("always_off", nil, "AlwaysOffSampler", 0),
      (" TraceIDRatio ", "0.25", "TraceIDRatioBased{0.25}", 0),
      ("traceidratio", "0.00001", "TraceIDRatioBased{1e-05}", 0),
      ("traceidratio", "x", "TraceIDRatioBased{1}", 1), ("traceidratio", "nan", "TraceIDRatioBased{1}", 1),
      ("parentbased_traceidratio", "0.1", "ParentBased{root:TraceIDRatioBased{0.1}", 0),
      ("xray", nil, "ParentBased{root:AlwaysOnSampler", 1),
    ] as [(String?, String?, String, Int)])
  func readsTheEnvironment(_ name: String?, _ argument: String?, _ want: String, _ reports: Int) {
    var count = 0
    let sampler = Telemetry.Sampler(name: name, argument: argument) { _ in count += 1 }
    #expect(sampler.description.hasPrefix(want) && count == reports)
  }

  @Test func anUnsampledSpanStillCarriesItsTrace() throws {
    let test = try TestTelemetry { $0.sampler = .alwaysOff }
    test.telemetry.withSpan("a") { span in
      #expect(!span.isRecording && span.context?.isSampled == false)
      #expect(test.telemetry.propagation.spanContext == span.context)
    }
    #expect(test.spans.items.isEmpty)
  }
}

@Suite struct ContextTests {
  @Test func twoHundredTasksKeepTheirSpans() async throws {
    let test = try TestTelemetry()
    let telemetry = test.telemetry
    await telemetry.withSpan("root") { _ in
      await withTaskGroup(of: Void.self) { group in
        for index in 0..<200 {
          group.addTask {
            await telemetry.withSpan("t\(index)") { span in
              await Task.yield()
              telemetry.withSpan("c\(index)") { _ in }
              #expect(telemetry.activeSpan === span)
            }
          }
        }
      }
    }
    let root = try test.span("root")
    for index in 0..<200 {
      let task = try test.span("t\(index)")
      #expect(try task.parent == root.context && test.span("c\(index)").parent == task.context)
    }
  }

  @MainActor private final class Screen {
    var count = 0

    func load(_ telemetry: Telemetry) async {
      await telemetry.withSpan("load") { _ in
        count += 1
        await Task.yield()
        MainActor.assertIsolated()
        count += 1
      }
    }
  }

  private actor Store {
    var count = 0

    func save(_ telemetry: Telemetry) async {
      await telemetry.withSpan("save") { _ in
        count += 1
        await Task.yield()
        count += 1
      }
    }
  }

  @Test func staysOnTheActorOfTheCaller() async throws {
    let test = try TestTelemetry()
    try await Task { @MainActor in
      let screen = Screen()
      await screen.load(test.telemetry)
      try #require(screen.count == 2)
    }.value
    let store = Store()
    await store.save(test.telemetry)
    #expect(await store.count == 2)
  }

  @Test func aTaskTakesTheContextAndADetachedOneDoesNot() async throws {
    let telemetry = try TestTelemetry().telemetry
    await telemetry.withSpan("a") { span in
      #expect(await Task { telemetry.activeSpan === span }.value)
      #expect(await Task.detached { telemetry.activeSpan == nil }.value)
    }
  }

  @Test func wrapCarriesTheContextToAQueue() async throws {
    let telemetry = try TestTelemetry().telemetry
    let queue = DispatchQueue(label: "test")
    await telemetry.withSpan("a") { span in
      let found = await withCheckedContinuation { done in
        let check = telemetry.wrap { (number: Int, text: String) in
          done.resume(returning: number == 1 && text == "x" && telemetry.activeSpan === span)
        }
        queue.async {
          #expect(telemetry.activeSpan == nil)
          check(1, "x")
        }
      }
      #expect(found)
    }
  }

  @Test func aWrappedClosureLeavesOtherHandlesAlone() throws {
    let (first, second) = (try TestTelemetry().telemetry, try TestTelemetry().telemetry)
    let (check, a) = first.withSpan("a") { a in
      (
        first.wrap { () throws -> Telemetry.Span? in
          #expect(first.activeSpan === a)
          if second.activeSpan == nil { throw Broken() }
          return second.activeSpan
        }, a
      )
    }
    let (found, b) = try second.withSpan("b") { b in (try check(), b) }
    #expect(found === b)
    #expect(throws: Broken.self) { try check() }
    #expect(first.activeSpan == nil && !a.isRecording)
  }

  @Test func twoHandlesDoNotHideEachOther() throws {
    let (first, second) = (try TestTelemetry(), try TestTelemetry())
    first.telemetry.withSpan("a") { a in
      second.telemetry.withSpan("b") { b in
        first.telemetry.withSpan("c") { _ in #expect(second.telemetry.activeSpan === b) }
        #expect(first.telemetry.activeSpan === a)
      }
    }
    #expect(try first.span("c").parent == first.span("a").context)
    #expect(try second.span("b").parent == nil && second.spans.items.count == 1)
  }

  /// A closure can outlive the handle whose context it carries. The context keeps the identity of that handle
  /// alive, so no new handle can have the same one.
  @Test func aStoredContextKeepsTheIdentityOfItsHandle() throws {
    let token = try #require(RecordingGate.alwaysOpen().token)
    var storage = ContextStorage()
    var id: HandleID? = HandleID()
    weak let kept = id
    if let id { storage[id] = Context(token: token) }
    id = nil
    #expect(kept != nil)
    #expect(storage[HandleID()] == nil)
    if let kept { #expect(storage[kept] != nil) }
  }

  @Test func continuesTheTraceOfAnotherService() async throws {
    let test = try TestTelemetry()
    let telemetry = test.telemetry
    let trace = "4bf92f3577b34da6a3ce929d0e0e4736"
    let headers = ["traceparent": ["00-\(trace)-00f067aa0ba902b7-01"], "baggage": ["tenant=a"]]
    var sent: [String: String] = [:]
    await telemetry.withPropagation(telemetry.extract { headers[$0] ?? [] }) {
      #expect(telemetry.activeSpan == nil && telemetry.baggage["tenant"] == "a")
      await Task.yield()
      telemetry.withSpan("server") { _ in
        var baggage = telemetry.baggage
        baggage["user"] = "1"
        telemetry.withBaggage(baggage) { telemetry.inject { sent[$0] = $1 } }
      }
    }
    let server = try test.span("server")
    #expect(server.context.traceID.description == trace && server.parent?.isRemote == true)
    #expect(sent == ["traceparent": "00-\(trace)-\(server.context.spanID)-01", "baggage": "tenant=a,user=1"])
    telemetry.withSpan("root", parent: .none) { #expect($0.context?.traceID.description != trace) }
  }

  @Test func aDisabledHandlePassesTheTraceOn() throws {
    let test = try TestTelemetry { $0.isDisabled = true }
    let telemetry = test.telemetry
    var sent: [String: String] = [:]
    telemetry.withSpan("a") { span in
      #expect(span.context == nil)
      telemetry.inject { sent[$0] = $1 }
    }
    #expect(sent.isEmpty)
    let parent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    telemetry.withPropagation(telemetry.extract { $0 == "traceparent" ? [parent] : [] }) {
      telemetry.withSpan("a") { span in
        #expect(!span.isRecording)
        telemetry.inject { sent[$0] = $1 }
      }
    }
    #expect(sent == ["traceparent": parent] && test.spans.items.isEmpty)
  }
}

@Suite struct RecordingGateTests {
  @Test func workKeepsTheTokenItStartedWith() async throws {
    let gate = RecordingGate.closed()
    let test = try TestTelemetry { $0.gate = gate }
    let telemetry = test.telemetry
    let pending = telemetry.startSpan("pending")
    #expect(pending.context == nil)
    gate.open()
    pending.end()
    #expect(test.spans.items.isEmpty)

    let first = telemetry.startSpan("first")
    telemetry.startSpan("kept").end()
    telemetry.stopRecording()
    #expect(test.spans.items.isEmpty, "closing the gate forgets what is stored")
    first.end()
    gate.open()
    let second = telemetry.startSpan("second")
    first.end()
    second.end()
    #expect(test.spans.items.map(\.name) == ["second"])
  }

  @Test func aSuspendedTaskCannotPassItsTraceIntoANewGrant() async throws {
    let gate = RecordingGate.closed()
    gate.open()
    let test = try TestTelemetry { $0.gate = gate }
    let telemetry = test.telemetry
    var baggage = Telemetry.Baggage()
    baggage["user"] = "1"
    await telemetry.withBaggage(baggage) {
      await telemetry.withSpan("old") { old in
        telemetry.stopRecording()
        await Task.yield()
        #expect(telemetry.activeSpan == nil && telemetry.propagation == .init())
        gate.open()
        #expect(telemetry.activeSpan == nil && telemetry.baggage.isEmpty)
        telemetry.withSpan("new") { #expect($0.context?.traceID != old.context?.traceID) }
      }
    }
    #expect(test.spans.items.map(\.name) == ["new"])
    #expect(try test.span("new").parent == nil)
  }

  /// Everything a handle gave out before the gate closed is worth nothing after it.
  @Test func nothingThatWasKeptPassesIntoANewGrant() throws {
    let gate = RecordingGate.closed()
    let test = try TestTelemetry { $0.gate = gate }
    let telemetry = test.telemetry
    let pending = telemetry.withRecord { $0 }
    pending.set("a", "before")
    gate.open()
    var baggage = Telemetry.Baggage()
    baggage["user"] = "1"
    let (kept, record, context) = telemetry.withBaggage(baggage) {
      telemetry.withRecord { record in
        record.set("a", "old")
        return telemetry.withSpan("old") { (telemetry.propagation, record, $0.context) }
      }
    }
    #expect(kept.baggage["user"] == "1" && kept.spanContext == context)
    telemetry.stopRecording()
    gate.open()
    record.set("a", "new")
    #expect(record.snapshot.isEmpty && pending.snapshot.isEmpty)

    let old = try #require(context)
    telemetry.withPropagation(kept) {
      #expect(telemetry.propagation == .init())
      telemetry.withSpan("a", links: [.init(to: old)]) { $0.addLink(.init(to: old)) }
    }
    telemetry.startSpan("b", parent: .context(old)).end()
    #expect(test.spans.items.count == 2)
    #expect(test.spans.items.allSatisfy { $0.parent == nil && $0.links.isEmpty && $0.context.traceID != old.traceID })
  }

  /// Every part of what a handle gave out ends with its grant, however the application puts it together again.
  @Test func noPartOfWhatWasKeptPassesIntoANewGrant() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let test = try TestTelemetry { $0.gate = gate }
    let telemetry = test.telemetry
    let header = Telemetry.Propagation(
      spanContext: telemetry.startSpan("remote").context.map { .init(traceID: $0.traceID, spanID: $0.spanID) },
      baggage: .init(header: "user=before"))
    let (baggage, remote, own) = telemetry.withPropagation(header) {
      (telemetry.baggage, telemetry.propagation.spanContext, telemetry.withSpan("a") { $0.context })
    }
    #expect(baggage["user"] == "before" && remote == header.spanContext && own?.traceID == remote?.traceID)
    gate.close()
    gate.open()
    var changed = baggage
    changed["more"] = "1"
    var sent: [String] = []
    for kept in [baggage, changed] {
      telemetry.withBaggage(kept) { telemetry.inject { sent.append($0 + $1) } }
      telemetry.withPropagation(.init(baggage: kept)) { telemetry.inject { sent.append($0 + $1) } }
    }
    for kept in [remote, own] {
      telemetry.withPropagation(.init(spanContext: kept)) {
        telemetry.inject { sent.append($0 + $1) }
        #expect(telemetry.withSpan("b") { $0.context?.traceID } != kept?.traceID)
      }
    }
    #expect(sent.isEmpty)
    // What came from a header still counts.
    telemetry.withPropagation(header) { #expect(telemetry.propagation == header) }
  }

  /// A request without headers does not cut the trace it is part of.
  @Test func whatAPropagationLacksStaysAsItIs() throws {
    let telemetry = try TestTelemetry().telemetry
    telemetry.withBaggage(.init(header: "a=1")) {
      telemetry.withSpan("a") { span in
        telemetry.withPropagation(telemetry.extract { _ in [] }) {
          #expect(telemetry.activeSpan === span && telemetry.baggage["a"] == "1")
        }
        telemetry.withPropagation(.init(baggage: .init(header: "b=2"))) {
          #expect(telemetry.activeSpan === span && telemetry.baggage.description == "b=2")
        }
      }
    }
  }

  /// A handle that takes over the work of another one gives it up when the other loses its permission.
  @Test func whatAnotherHandleGaveEndsWithItsGrant() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let first = try TestTelemetry { $0.gate = gate }.telemetry
    let second = try TestTelemetry().telemetry
    let given = first.withBaggage(.init(header: "a=1")) { first.withSpan("a") { _ in first.propagation } }
    func headers() -> [String] {
      var names: [String] = []
      second.inject { name, _ in names.append(name) }
      return names.sorted()
    }
    second.withPropagation(given) {
      second.withSpan("b") { span in
        #expect(span.context?.traceID == given.spanContext?.traceID && headers() == ["baggage", "traceparent"])
        gate.close()
        #expect(headers().isEmpty && second.baggage.isEmpty && second.propagation.spanContext == nil)
        #expect(second.withSpan("c") { $0.context?.traceID } != given.spanContext?.traceID)
      }
      #expect(headers().isEmpty)
    }
  }

  /// Work of one handle that continues the work of another needs the permission of both until it is sent.
  @Test func aGrantCoversWhatOtherHandlesMadeFromIt() throws {
    let gate = RecordingGate.closed()
    let logs = MemoryProcessor<Telemetry.LogRecord>()
    let closes = Lock(false)
    let first = try TestTelemetry { $0.gate = gate }.telemetry
    let test = try TestTelemetry {
      $0.logs.processors = [logs]
      $0.logs.replace = { attribute in
        if closes.withLock({ $0 }) { gate.close() }
        return attribute
      }
    }
    let second = test.telemetry
    func given() throws -> Telemetry.SpanContext {
      gate.open()
      return try #require(first.withSpan("a") { $0.context })
    }

    let child = second.startSpan("child", parent: .context(try given()))
    #expect(child.isRecording)
    gate.close()
    #expect(!child.isRecording)
    child.end()
    #expect(test.spans.items.isEmpty)

    let linked = second.startSpan("linked", links: [.init(to: try given())])
    gate.close()
    linked.end()
    #expect(try test.span("linked").links.isEmpty)

    // What is stored already goes too.
    second.startSpan("stored child", parent: .context(try given())).end()
    second.startSpan("stored link", links: [.init(to: try given())]).end()
    #expect(test.spans.items.count == 3)
    first.stopRecording()
    #expect(test.spans.items.map(\.name) == ["linked"])

    try second.withPropagation(.init(spanContext: given())) {
      second.event("kept", attributes: ["a": 1])
      #expect(logs.items.map(\.message) == ["kept"])
      closes.withLock { $0 = true }
      second.event("lost", attributes: ["a": 1])
    }
    #expect(logs.items.isEmpty, "both name a span whose grant has ended")
    second.event("later", attributes: ["host.ip": "1"])
    #expect(logs.items.last?.message == "later")
  }

  /// The code of the application does not run for a record that can no longer be written.
  @Test func theReplacerDoesNotSeeALostRecord() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let calls = Lock(0)
    let first = try TestTelemetry { $0.gate = gate }.telemetry
    let second = try TestTelemetry {
      $0.logs.replace = { attribute in
        calls.withLock { $0 += 1 }
        return attribute
      }
    }.telemetry
    struct Closing: CustomStringConvertible, Sendable {
      let gate: RecordingGate
      var description: String {
        gate.close()
        return "x"
      }
    }
    second.withPropagation(first.withSpan("a") { _ in first.propagation }) {
      second.logger(label: "x").info("m", metadata: ["a": .stringConvertible(Closing(gate: gate))])
    }
    #expect(calls.withLock { $0 } == 0)
  }

  /// Baggage that stays in the process has no say about the span that leaves it.
  @Test func filteredBaggageDoesNotHoldBackTheTrace() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let first = try TestTelemetry { $0.gate = gate }.telemetry
    struct Closing: Telemetry.Propagator {
      let gate: RecordingGate
      var fields: [String] { [] }
      func inject(_ propagation: Telemetry.Propagation, set: (String, String) -> Void) { gate.close() }
      func extract(_ get: (String) -> [String], into propagation: inout Telemetry.Propagation) {}
    }
    let second = try TestTelemetry {
      $0.propagators = Propagators([Closing(gate: gate), Telemetry.TraceContextPropagator()]) { _ in false }
    }.telemetry
    var names: [String] = []
    second.withBaggage(first.withBaggage(.init(header: "a=1")) { first.baggage }) {
      second.withSpan("b") { _ in second.inject { name, _ in names.append(name) } }
    }
    #expect(names == ["traceparent"])
  }

  /// Violations belong to the handle, whatever its work continues.
  @Test func aForeignParentDoesNotResetTheCounts() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let first = try TestTelemetry { $0.gate = gate }.telemetry
    let second = try TestTelemetry().telemetry
    for parent in [nil, first.startSpan("a").context, nil] {
      second.startSpan("b", parent: parent.map { .context($0) } ?? .none, attributes: ["host.ip": "1"]).end()
    }
    #expect(second.violations.totals.values.reduce(0, +) == 3)
  }

  @Test func thePublicPropagatorsWriteNothingThatHasEnded() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let telemetry = try TestTelemetry { $0.gate = gate }.telemetry
    let kept = telemetry.withBaggage(.init(header: "a=1")) { telemetry.withSpan("a") { _ in telemetry.propagation } }
    var names: [String] = []
    let propagators: [any Telemetry.Propagator] = [
      Telemetry.TraceContextPropagator(), Telemetry.BaggagePropagator(),
    ]
    for propagator in propagators { propagator.inject(kept) { name, _ in names.append(name) } }
    #expect(names == ["traceparent", "baggage"])
    gate.close()
    for propagator in propagators { propagator.inject(kept) { name, _ in names.append(name) } }
    #expect(names.count == 2)

    // The code that takes a header can end the grant before the next one.
    gate.open()
    let state = try #require(Telemetry.TraceState(header: "shop=abc"))
    let remote = Telemetry.SpanContext(
      traceID: try #require(kept.spanContext?.traceID), spanID: try #require(kept.spanContext?.spanID),
      traceState: state)
    names = []
    let stated = telemetry.withPropagation(.init(spanContext: remote)) { telemetry.propagation }
    Telemetry.TraceContextPropagator().inject(stated) { name, _ in
      names.append(name)
      gate.close()
    }
    #expect(names == ["tracestate"])
  }

  private struct Described: Error, CustomStringConvertible {
    let reads: Lock<Int>
    var description: String {
      reads.withLock { $0 += 1 }
      return "x"
    }
  }

  @Test func anOpenSpanStopsRecordingWithItsGrant() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let test = try TestTelemetry { $0.gate = gate }
    let span = test.telemetry.startSpan("a")
    #expect(span.isRecording)
    gate.close()
    #expect(!span.isRecording)
    gate.open()
    let reads = Lock(0)
    span.recordError(Described(reads: reads))
    span.setAttribute("a", 1)
    span.addEvent("e")
    #expect(!span.isRecording && reads.withLock { $0 } == 0)
    span.end()
    #expect(test.spans.items.isEmpty)
  }

  /// A carrier that closes and opens the gate before a later reading of the context, as another thread could.
  private struct ReopeningCarrier: ContextCarrier {
    let inner = TaskLocalCarrier()
    let gate: RecordingGate
    /// The number of the reading that finds the gate opened again, counted down.
    let reading: Lock<Int>

    var storage: ContextStorage {
      if reading.withLock({
        $0 -= 1; return $0 == 0
      }) {
        gate.close()
        gate.open()
      }
      return inner.storage
    }

    func withStorage<Result>(_ storage: ContextStorage, _ body: () throws -> Result) rethrows -> Result {
      try inner.withStorage(storage, body)
    }

    nonisolated(nonsending) func withStorage<Result>(
      _ storage: ContextStorage, _ body: nonisolated(nonsending) () async throws -> Result
    ) async rethrows -> Result {
      try await inner.withStorage(storage, body)
    }
  }

  @Test func aSpanTakesItsParentAndItsTokenTogether() throws {
    let gate = RecordingGate.closed()
    gate.open()
    let reading = Lock(0)
    let test = try TestTelemetry {
      $0.gate = gate
      $0.carrier = ReopeningCarrier(gate: gate, reading: reading)
    }
    let telemetry = test.telemetry
    let starts: [() -> Void] = [{ telemetry.startSpan("a").end() }, { telemetry.withSpan("a") { _ in } }]
    for start in starts {
      telemetry.withSpan("old") { _ in
        let before = gate.token
        reading.withLock { $0 = 2 }
        start()
        reading.withLock { $0 = 0 }
        // A span may have the old parent only when it also belongs to the old grant.
        #expect(gate.token === before || test.spans.items.allSatisfy { $0.parent == nil })
      }
      gate.close()
      test.spans.discard()
      gate.open()
    }
  }

  private struct FixedPropagator: Telemetry.Propagator {
    var fields: [String] { ["custom"] }
    func inject(_ propagation: Telemetry.Propagation, set: (String, String) -> Void) { set("custom", "fixed") }
    func extract(_ get: (String) -> [String], into propagation: inout Telemetry.Propagation) {}
  }

  @Test func aClosedGateSendsNoHeader() throws {
    let gate = RecordingGate.closed()
    let closes = Lock(false)
    let test = try TestTelemetry {
      $0.gate = gate
      $0.propagators = Propagators([FixedPropagator(), Telemetry.TraceContextPropagator()]) { _ in
        if closes.withLock({ $0 }) {
          gate.close()
          gate.open()
        }
        return true
      }
    }
    let telemetry = test.telemetry
    var sent: [String] = []
    telemetry.inject { sent.append($0 + $1) }
    #expect(sent.isEmpty)
    gate.open()
    telemetry.withBaggage(.init(header: "a=1")) {
      telemetry.inject { sent.append($0 + $1) }
      #expect(sent == ["customfixed"])
      closes.withLock { $0 = true }
      telemetry.inject { sent.append($0 + $1) }
      #expect(sent == ["customfixed"])
    }
  }
}
