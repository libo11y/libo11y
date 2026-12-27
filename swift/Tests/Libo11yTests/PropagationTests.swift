import Testing

@testable import Libo11y

private typealias TraceState = Telemetry.TraceState
private typealias Baggage = Telemetry.Baggage

private let trace = "4bf92f3577b34da6a3ce929d0e0e4736"
private let span = "00f067aa0ba902b7"

@Suite struct IDTests {
  @Test func readsAndWritesHex() throws {
    let id = try #require(Telemetry.TraceID(hex: trace))
    #expect(id.description == trace && id.bytes.count == 16 && id.bytes.first == 0x4B)
    #expect(try #require(Telemetry.SpanID(hex: span)).description == span)
  }

  @Test(arguments: [
    "", String(repeating: "0", count: 32), trace.uppercased(), String(trace.dropLast()), trace + "0",
    String(trace.dropLast()) + "g", String(trace.dropLast(2)) + "\u{e9}",
  ])
  func refusesABadTraceID(_ hex: String) {
    #expect(Telemetry.TraceID(hex: hex) == nil)
  }

  @Test func randomIDsAreValidAndDiffer() {
    let ids = (0..<1_000).map { _ in Telemetry.TraceID.random() }
    #expect(Set(ids).count == ids.count)
    #expect(ids.allSatisfy { Telemetry.TraceID(hex: $0.description) == $0 })
  }
}

@Suite struct TraceStateTests {
  @Test func readsAHeader() throws {
    let state = try #require(TraceState(header: " a=1 ,,\tt0@s=x y\t"))
    #expect(state.description == "a=1,t0@s=x y")
    #expect(state["t0@s"] == "x y" && state["b"] == nil)
  }

  @Test(arguments: ["a", "A=1", "a=", "a=1,a=2", "1a=1", "a@1b=1", "a =1", "a=\u{e9}", "a=1=2", "@b=1"])
  func dropsAWholeHeaderWithABadMember(_ header: String) {
    #expect(TraceState(header: "ok=1," + header) == nil)
  }

  @Test func holds32Members() throws {
    let members = (0..<32).map { "k\($0)=v" }
    let state = try #require(TraceState(header: members.joined(separator: ",")))
    #expect(TraceState(header: (members + ["k32=v"]).joined(separator: ",")) == nil)
    let changed = try #require(state.setting("new", to: "1"))
    #expect(changed.description.hasPrefix("new=1,k0=v,") && changed["k31"] == nil && changed["k30"] == "v")
    #expect(state.setting("k5", to: "2")?.description.hasPrefix("k5=2,k0=v,k1=v,") == true)
    #expect(state.setting("K", to: "1") == nil && state.setting("k", to: "a,b") == nil)
  }
}

@Suite struct BaggageTests {
  @Test(arguments: [
    ("a=1,b=2", "a=1,b=2"), (" a = 1 ; p ; q=%31 ,b=2", "a=1; p ; q=%31 ,b=2"), ("a=%20x%2C", "a=%20x%2C"),
    ("a=1,a=2", "a=2"), ("a=1,b=2,a=3", "a=3,b=2"), ("bad,a=1", "a=1"), ("a=1;=x,b=2", "b=2"), ("a=,b", "a="),
    ("a=%zz,b=1", "b=1"), ("a=\u{e9},b=1", "b=1"), ("a=%C3%A9", "a=%C3%A9"), ("a=%FF%FE", "a=%EF%BF%BD%EF%BF%BD"),
    ("a=1;;p;", "a=1;p"), ("", ""), (",,", ""), ("a=1=2", "a=1=2"), ("\u{3000}a=1", "a=1"),
  ])
  func readsAHeader(_ header: String, _ want: String) {
    #expect(Baggage(header: header).description == want)
  }

  @Test func setsAndRemovesValues() {
    var baggage = Baggage()
    baggage["tenant"] = "caf\u{e9}, 1"
    baggage["not a token"] = "x"
    baggage["b"] = "2"
    #expect(baggage.description == "tenant=caf%C3%A9%2C%201,b=2")
    #expect(baggage["tenant"] == "caf\u{e9}, 1")
    baggage["tenant"] = nil
    #expect(baggage.members.map(\.key) == ["b"])
  }

  @Test func staysWithinItsLimits() {
    var baggage = Baggage(header: (0..<70).map { "k\($0)=v" }.joined(separator: ","))
    #expect(baggage.members.count == 64)
    baggage["more"] = "x"
    #expect(baggage["more"] == nil)
    baggage["k0"] = String(repeating: "x", count: 8_000)
    #expect(baggage["k0"] == "v", "it would be longer than 8192 bytes")
    #expect(Baggage(header: "a=" + String(repeating: "x", count: 8_191)).isEmpty)
  }
}

@Suite struct PropagatorTests {
  private func extract(_ headers: [String: [String]]) -> Telemetry.Propagation {
    var propagation = Telemetry.Propagation()
    Propagators([Telemetry.TraceContextPropagator(), Telemetry.BaggagePropagator()]) { _ in true }
      .extract({ headers[$0] ?? [] }, into: &propagation)
    return propagation
  }

  @Test func readsATraceparent() throws {
    let context = try #require(
      extract(["traceparent": ["00-\(trace)-\(span)-01"], "tracestate": ["a=1", "b=2"]]).spanContext)
    #expect(context.traceID.description == trace && context.spanID.description == span)
    #expect(context.isSampled && context.isRemote && context.traceState.description == "a=1,b=2")
  }

  @Test(arguments: [
    ("00-\(trace)-\(span)-03", true), ("01-\(trace)-\(span)-ff-more", true), ("cc-\(trace)-\(span)-01", true),
    ("00-\(trace)-\(span)-04", false), ("00-\(trace)-\(span)-01-", false), ("ff-\(trace)-\(span)-01", false),
    ("00-\(trace)-\(span)", false), ("00-\(trace.uppercased())-\(span)-01", false), ("0-\(trace)-\(span)-01", false),
    ("00-\(trace)-0000000000000000-01", false), ("00-\(trace)-\(span)-0A", false), ("+1-\(trace)-\(span)-01", false),
  ])
  func checksATraceparent(_ header: String, _ isValid: Bool) {
    #expect((extract(["traceparent": [header]]).spanContext != nil) == isValid)
  }

  @Test func aBadTracestateKeepsTheTrace() {
    let context = extract(["traceparent": ["00-\(trace)-\(span)-00"], "tracestate": ["BAD"]]).spanContext
    #expect(context?.traceState.isEmpty == true && context?.isSampled == false)
  }

  @Test func joinsBaggageHeaders() {
    #expect(extract(["baggage": ["a=1,b=2", "b=3"]]).baggage.description == "a=1,b=3")
  }

  @Test func writesHeadersAndFiltersBaggage() throws {
    let context = Telemetry.SpanContext(
      traceID: try #require(.init(hex: trace)), spanID: try #require(.init(hex: span)), flags: 0xFF,
      traceState: try #require(.init(header: "a=1")))
    let propagators = Propagators([Telemetry.TraceContextPropagator(), Telemetry.BaggagePropagator()]) {
      $0 != "secret"
    }
    var headers: [String: String] = [:]
    propagators.inject(propagators.filter(.init(spanContext: context, baggage: .init(header: "secret=1,b=2")))) {
      headers[$0] = $1
    }
    #expect(headers == ["traceparent": "00-\(trace)-\(span)-03", "tracestate": "a=1", "baggage": "b=2"])
    #expect(propagators.fields == ["traceparent", "tracestate", "baggage"])

    headers = [:]
    propagators.inject(propagators.filter(.init(baggage: .init(header: "secret=1")))) { headers[$0] = $1 }
    #expect(headers.isEmpty)
  }
}
