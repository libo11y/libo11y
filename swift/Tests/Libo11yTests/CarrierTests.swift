import Foundation
import Libo11yTesting
import Testing

@testable import Libo11y

@Suite struct CarrierTests {
  private typealias Carrier = Telemetry.Carrier

  @Test func sharedVectors() throws {
    struct Vector: Decodable {
      let name: String
      let `in`: String?
      let trace_id, span_id, tracestate, baggage: String?
      let trace_flags: UInt8?
      let want_error: Bool?
      let want_text, want_traceparent, want_tracestate, want_baggage: String
      let want_zero: Bool
    }
    struct Cases: Decodable {
      let max_bytes: Int
      let encode_cases, parse_cases: [Vector]
    }
    let cases = try Conformance.vectors("detached-carrier", as: Cases.self)
    #expect(Carrier.maximumByteCount == cases.max_bytes)
    for vector in cases.encode_cases + cases.parse_cases {
      let carrier: Carrier
      if let text = vector.in {
        if vector.want_error == true {
          #expect(throws: Carrier.Invalid.self) { try Carrier(text) }
          continue
        }
        carrier = try Carrier(text)
      } else if let trace = Telemetry.TraceID(hex: vector.trace_id ?? ""),
        let span = Telemetry.SpanID(hex: vector.span_id ?? "")
      {
        let context = Telemetry.SpanContext(traceID: trace, spanID: span, flags: vector.trace_flags ?? 0)
        carrier = Carrier(context, state: vector.tracestate ?? "", baggage: vector.baggage ?? "")
      } else {
        carrier = Carrier()
      }
      #expect(carrier.isEmpty == vector.want_zero, "\(vector.name)")
      #expect(carrier.description == vector.want_text, "\(vector.name)")
      #expect(carrier.traceparent == vector.want_traceparent)
      #expect(carrier.tracestate == vector.want_tracestate)
      #expect(carrier.baggage == vector.want_baggage)
    }
  }

  @Test func captureLinksAndProcessCarriers() async throws {
    var options = Libo11y.Options()
    options.allowsBaggage = { $0 != "drop" }
    let r = try Recorder(options)
    let t = r.telemetry
    #expect(t.capture().isEmpty)
    let carrier = t.withBaggage(.init(header: "user=one;tag,drop=two")) {
      t.withSpan("producer") { span in
        let env = t.childEnvironment(["TRACESTATE": "old=1", "PATH": "here"])
        #expect(env["PATH"] == "here" && env["TRACESTATE"] == "" && env["BAGGAGE"] == nil)
        #expect(Telemetry.processPropagation(env).spanContext?.spanID == span.context?.spanID)
        let frame = t.injectingFrame(["baggage": "stale", "id": "4"])
        #expect(frame["id"] == "4" && frame["baggage"] == "user=one;tag")
        #expect(t.extractFrame(frame).spanContext?.spanID == span.context?.spanID)
        return t.capture()
      }
    }
    let parsed = try Carrier(carrier.description)
    #expect(parsed.spanContext?.isRemote == true && parsed.baggage == "user=one;tag")
    await t.withBaggage(.init(header: "user=old,ambient=ok")) {
      await t.withSpan("outer") { outer in
        await t.withLinkedSpan("worker", from: [parsed, carrier, Carrier()]) { span in
          await Task.yield()
          #expect(span.context?.traceID != outer.context?.traceID)
          #expect(t.baggage["user"] == "one" && t.baggage["ambient"] == "ok")
        }
        #expect(t.baggage["user"] == "old")
      }
    }
    let worker = try #require(r.spans.first { $0.name == "worker" })
    #expect(worker.parent == nil && worker.links.map(\.context) == [parsed.spanContext])
    #expect(t.childEnvironment(["TRACEPARENT": "old", "TRACESTATE": "t=s"]).isEmpty)
  }

  @Test func aCarrierRetiresWithItsGrant() throws {
    var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
    options.environment = .hermetic
    let gate = RecordingGate.closed()
    gate.open()
    let t = try Libo11y.make(options, gate: gate)
    let carrier = t.withSpan("producer") { _ in t.capture() }
    #expect(!carrier.isEmpty)
    t.stopRecording()
    gate.open()
    #expect(carrier.description.isEmpty && carrier.spanContext == nil)
    let r = try Recorder()
    r.telemetry.withLinkedSpan("consumer", from: [carrier]) { _ in }
    #expect(r.spans.first?.links.isEmpty == true)
  }

  @Test func withdrawingForeignBaggageKeepsTheProducerLink() throws {
    var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
    options.environment = .hermetic
    let gate = RecordingGate.closed()
    gate.open()
    let app = try Libo11y.make(options, gate: gate)
    let bag = app.withBaggage(.init(header: "user=old")) { app.baggage }
    let r = try Recorder()
    let service = r.telemetry
    let carrier = service.withBaggage(bag) { service.withSpan("producer") { _ in service.capture() } }
    let parent = try #require(carrier.spanContext)
    let trace = carrier.traceparent
    service.withLinkedSpan("consumer", from: [carrier]) { _ in
      #expect(service.baggage["user"] == "old")
      app.stopRecording()
      #expect(service.baggage.isEmpty)
    }
    #expect(carrier.description == "traceparent=" + trace && carrier.baggage.isEmpty)
    #expect(r.spans.last?.links.map(\.context) == [parent])
  }

  @Test func frameKeepsItsTraceWhenTheBaggageFilterWithdrawsConsent() throws {
    var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
    options.environment = .hermetic
    let gate = RecordingGate.closed()
    gate.open()
    let app = try Libo11y.make(options, gate: gate)
    let bag = app.withBaggage(.init(header: "user=old")) { app.baggage }
    var config = Libo11y.Options()
    config.allowsBaggage = { _ in
      app.stopRecording()
      return true
    }
    let service = try Recorder(config).telemetry
    try service.withBaggage(bag) {
      try service.withSpan("producer") { span in
        let frame = service.injectingFrame(["id": "4", "Baggage": "stale"])
        let trace = try #require(service.extractFrame(frame).spanContext)
        #expect(frame["id"] == "4" && frame.count == 2)
        #expect(trace.spanID == span.context?.spanID)
      }
    }
  }

  @Test func carrierReplacementsShareTheAvailableSpace() {
    let padding = String(repeating: "x", count: Telemetry.Baggage.maximumByteCount - "a=1,b=".utf8.count)
    for header in ["a=longer,b=2", "b=2,a=longer"] {
      var bag = Telemetry.Baggage(header: "a=1,b=" + padding)
      #expect(bag.description.utf8.count == Telemetry.Baggage.maximumByteCount)
      bag.merge(.init(header: header))
      #expect(bag["a"] == "longer" && bag["b"] == "2")
    }
  }
}

extension CarrierTests {
  @Test func malformedMemberDoesNotInvalidateItsTrace() throws {
    let parent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    let carrier = try Telemetry.Carrier("traceparent=\(parent)&baggage=a%3D1%2Cbad%3D%FF%2Cb%3D2")
    #expect(carrier.baggage == "a=1,b=2" && carrier.traceparent == parent)
    #expect(throws: Telemetry.Carrier.Invalid.self) { try Telemetry.Carrier("traceparent=\(parent)&extra=%XY") }
  }

  @Test func malformedBaggageKeepsTheWinningDuplicateBytes() throws {
    let parent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    // Both values decode to the same character, but only the second has the winning bytes.
    let carrier = try Carrier("traceparent=\(parent)&baggage=a=%25C3%25A9,b=2,a=e%25CC%2581,bad")
    #expect(carrier.baggage == "b=2,a=e%CC%81")
  }

  @Test func captureDropsStateBeforeOversizedCustomBaggage() throws {
    struct Huge: Telemetry.Propagator {
      let fields = ["baggage"]
      func inject(_ propagation: Telemetry.Propagation, set: (String, String) -> Void) {
        set("baggage", String(repeating: "a", count: Telemetry.Carrier.maximumByteCount + 1))
      }
      func extract(_ get: (String) -> [String], into propagation: inout Telemetry.Propagation) {}
    }
    var options = Libo11y.Options()
    options.propagators = [Huge()]
    let t = try Recorder(options).telemetry
    let incoming = Telemetry.processPropagation([
      "TRACEPARENT": "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "TRACESTATE": "k=v",
    ])
    let carrier = t.withPropagation(incoming) { t.capture() }
    #expect(carrier.baggage.isEmpty && carrier.tracestate.isEmpty && !carrier.isEmpty)
  }

  @Test func truncationNeverRestoresALateDuplicate() throws {
    let prefix = "traceparent=00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01&baggage="
    let kept = (0..<64).map { "k\($0)=v" }.joined(separator: ",")
    #expect(try Carrier(prefix + kept + ",k0=late").baggage == kept)
    // Each invalid byte expands to nine escaped bytes when the parsed member is encoded.
    let huge = String(repeating: "%25FF", count: 911)
    #expect(try Carrier(prefix + "x=1,x=" + huge).baggage == "x=1")
  }
}
