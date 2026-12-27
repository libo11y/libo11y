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
      if let context = span.context { span.addLink(to: context) }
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
      span.addLink(to: other, attributes: ["host.ip": "10.0.0.1", "x": 1])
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
      ("traceidratio", "x", "AlwaysOnSampler", 1), ("traceidratio", "nan", "AlwaysOnSampler", 1),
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
}
