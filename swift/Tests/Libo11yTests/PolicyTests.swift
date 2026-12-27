import Foundation
import Libo11y
import Testing

@testable import Libo11yPolicy

private let hashKey = PIIHashKey(0..<32)
private let registry = AppRegistryFixture.shop

extension PIIMode {
  fileprivate var isDrop: Bool {
    if case .drop = self { true } else { false }
  }
}

private enum AppRegistryFixture {
  /// `shop.email` is `pii`, `shop.card` is `secret` and `shop.region` is `public`.
  static let shop = Result {
    try AppRegistry(
      namespace: "shop",
      attributes: [
        .init("shop.email", type: .string, sensitivity: .pii, cardinality: .unbounded),
        .init("shop.card", type: .string, sensitivity: .secret, cardinality: .unbounded),
        .init("shop.region", type: .string, sensitivity: .public, cardinality: .bounded),
      ])
  }
}

private func violations(secret: Int = 0, pii: Int = 0) -> Violations {
  var violations = Violations()
  violations.secret = secret
  violations.pii = pii
  return violations
}

/// A map inside `count` others, each under the key `n`.
private func nested(_ count: Int, _ innermost: AttributeValue) -> AttributeValue {
  (0..<count).reduce(innermost) { value, _ in .map(["n": value]) }
}

@Suite struct SensitivityPolicyTests {
  private func policy(_ mode: PIIMode) throws -> SensitivityPolicy {
    try SensitivityPolicy(mode: mode, registries: [registry.get()])
  }

  @Test func dropsWhatIsClassified() throws {
    var attributes: [String: AttributeValue] = [
      "host.ip": .string("10.0.0.1"), "http.request.header.authorization": .string("Bearer x"),
      "shop.email": .string("a@example.com"), "shop.card": .int(4111), "shop.region": .string("eu"),
      "service.name": .string("shop"), "anything": .bool(true),
    ]
    #expect(try policy(.drop).apply(to: &attributes) == violations(secret: 2, pii: 2))
    #expect(
      attributes == ["shop.region": .string("eu"), "service.name": .string("shop"), "anything": .bool(true)])
  }

  @Test func hashesPersonalDataAndStillDropsSecrets() throws {
    var attributes: [String: AttributeValue] = ["shop.email": .string("alice@example.com"), "shop.card": .int(1)]
    #expect(try policy(.hash(key: hashKey)).apply(to: &attributes) == violations(secret: 1, pii: 1))
    #expect(attributes == ["shop.email": .string("hmac-sha256:a59fc578d4cb46faab1d6eb348e7c74b")])
  }

  @Test func allowKeepsPersonalDataAndStillDropsSecrets() throws {
    var attributes: [String: AttributeValue] = ["shop.email": .string("a@example.com"), "shop.card": .int(1)]
    #expect(try policy(.allow).apply(to: &attributes) == violations(secret: 1))
    #expect(attributes == ["shop.email": .string("a@example.com")])
  }

  @Test func metricsNeverCarryATokenOrASecret() throws {
    for mode in [PIIMode.drop, .hash(key: hashKey), .allow] {
      let policy = try policy(mode)
      #expect(!policy.allowsOnMetric("shop.card"))
      #expect(policy.allowsOnMetric("shop.region"))
      #expect(policy.sensitivity(of: "k8s.pod.uid") == .internal && policy.allowsOnMetric("k8s.pod.uid"))
      #expect(policy.allowsOnMetric("anything"))
    }
    #expect(try !policy(.drop).allowsOnMetric("host.ip"))
    #expect(try !policy(.hash(key: hashKey)).allowsOnMetric("host.ip"))
    #expect(try policy(.allow).allowsOnMetric("host.ip"))
  }

  @Test func spansJudgeAMapByItsOwnKeyAndLogsByItsMembers() throws {
    let host: [String: AttributeValue] = ["host": .map(["ip": .string("10.0.0.1"), "name": .string("web")])]
    var span = host
    #expect(try policy(.drop).apply(to: &span).isEmpty)
    #expect(span == host)

    var log = host
    #expect(try policy(.drop).applyToLog(&log) == violations(pii: 1))
    #expect(log == ["host": .map(["name": .string("web")])])
  }

  @Test func logsWalkMapsInsideArrays() throws {
    var log: [String: AttributeValue] = [
      "host": .array([.map(["ip": .string("a")]), .string("kept"), .map(["ip": .string("b"), "x": .int(1)])]),
      "shop": .array([.map(["card": .int(1)])]),
      "names": .array([.string("a"), .string("b")]),
      "empty": .map([:]),
    ]
    #expect(try policy(.drop).applyToLog(&log) == violations(secret: 1, pii: 2))
    #expect(
      log == [
        "host": .array([.string("kept"), .map(["x": .int(1)])]), "names": .array([.string("a"), .string("b")]),
        "empty": .map([:]),
      ])
  }

  /// Under an empty key, a member's path is its own name.
  @Test func anEmptyKeyHidesNothing() throws {
    let members: AttributeValue = .map([
      "http.request.header.authorization": .string("Bearer x"), "host": .map(["ip": .string("10.0.0.1")]),
      "shop.email": .string("alice@example.com"), "x": .int(1),
    ])
    for holder in [members, .array([members]), .map(["": members])] {
      for (mode, pii) in [(PIIMode.drop, 2), (.hash(key: hashKey), 2), (.allow, 0)] {
        var log = ["": holder]
        #expect(try policy(mode).applyToLog(&log) == violations(secret: 1, pii: pii))
        let text = String(describing: log)
        #expect(!text.contains("Bearer"))
        #expect(text.contains("10.0.0.1") == (pii == 0) && text.contains("alice") == (pii == 0))
        #expect(text.contains("hmac-sha256:a59fc578") == (pii == 2 && !mode.isDrop))
      }
    }
  }

  @Test func aClassifiedMapIsJudgedWhole() throws {
    var log: [String: AttributeValue] = ["shop": .map(["email": .map(["a": .string("x"), "b": .int(2)])])]
    #expect(try policy(.hash(key: hashKey)).applyToLog(&log) == violations(pii: 1))
    #expect(log == ["shop": .map(["email": .string("hmac-sha256:8f869d729defead815553c4042ebdc88")])])
  }

  @Test func logsDropWhatIsPastTheDepthLimit() throws {
    for (depth, isKept) in [(16, true), (17, false)] {
      var log = ["a": nested(depth, .int(1))]
      #expect(try policy(.drop).applyToLog(&log).isEmpty)
      #expect(log["a"] == (isKept ? nested(depth, .int(1)) : nil))
    }
  }

  @Test func logsDropWhatIsPastTheBudget() throws {
    // The map costs one node, and each member another.
    let members = (0..<2048).map { (String(format: "k%04d", $0), AttributeValue.int($0)) }
    var log: [String: AttributeValue] = [
      "a": .map(Dictionary(members, uniquingKeysWith: { $1 })), "b": .map(["x": .int(1)]),
      "text": .array([AttributeValue](repeating: .string("x"), count: 5000)),
    ]
    let before = log
    #expect(try policy(.drop).applyToLog(&log).isEmpty)
    #expect(log["a"] == .map(Dictionary(members.prefix(2047), uniquingKeysWith: { $1 })))
    #expect(log["b"] == before["b"], "each attribute has its own budget")
    #expect(log["text"] == before["text"], "scalars in an array cost nothing")
  }

  @Test func arraysCountTowardsTheLimits() throws {
    func deep(_ arrays: Int) -> AttributeValue {
      (0..<arrays).reduce(.map(["ip": .string("x"), "y": .int(1)])) { value, _ in .array([value]) }
    }
    // Fifteen arrays and the map are 16 levels.
    var log: [String: AttributeValue] = ["a": deep(15), "b": deep(16)]
    #expect(try policy(.drop).applyToLog(&log).isEmpty)
    #expect(log == ["a": deep(15)])

    // The array costs one node, and each map three: one as an element, one as a map, one for its member.
    let address: AttributeValue = .map(["ip": .string("10.0.0.1")])
    let name: AttributeValue = .map(["name": .string("web")])
    log = ["host": .array([AttributeValue](repeating: name, count: 682) + [address, name])]
    #expect(try policy(.drop).applyToLog(&log).isEmpty, "nothing past the budget is looked at")
    #expect(log == ["host": .array([AttributeValue](repeating: name, count: 682))])
  }

  @Test func aHugeMapKeepsItsFirstMembers() throws {
    let members = (0..<50_000).map { (String(format: "k%05d", $0), AttributeValue.int($0)) }
    var log: [String: AttributeValue] = ["a": .map(Dictionary(members.shuffled(), uniquingKeysWith: { $1 }))]
    #expect(try policy(.drop).applyToLog(&log).isEmpty)
    #expect(log == ["a": .map(Dictionary(members.prefix(2047), uniquingKeysWith: { $1 }))])
  }

  @Test func refusesAShortKeyAndARepeatedNamespace() throws {
    #expect(throws: SensitivityPolicy.Failure.hashKeyTooShort) {
      try SensitivityPolicy(mode: .hash(key: PIIHashKey(0..<31)))
    }
    let registry = try registry.get()
    #expect(throws: SensitivityPolicy.Failure.duplicateNamespace("shop")) {
      try SensitivityPolicy(mode: .drop, registries: [registry, registry])
    }
  }

  @Test func namesTheRulesOfTheViolationMetric() {
    #expect(violations(secret: 2).byRule.map(\.rule) == ["secret_attribute"])
    #expect(violations(secret: 2, pii: 1).byRule.map(\.count) == [2, 1])
  }

  @Test func printingAKeyShowsNothing() {
    for mode in [String(describing: hashKey), String(reflecting: hashKey), "\(PIIMode.hash(key: hashKey))"] {
      #expect(mode.contains("[REDACTED]"))
      #expect(!mode.contains("31"))
    }
    var dumped = ""
    dump(PIIMode.hash(key: hashKey), to: &dumped)
    #expect(!dumped.contains("31"))
  }
}

@Suite struct PIITokenTests {
  private struct Vectors: Decodable {
    struct Case: Decodable {
      let name: String
      let value: AttributeValue
      let canonical: String
      let token: String

      enum CodingKeys: CodingKey { case name, kind, value, canonical, token }

      init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decode(String.self, forKey: .name)
        canonical = try container.decode(String.self, forKey: .canonical)
        token = try container.decode(String.self, forKey: .token)
        let json = try container.decode(JSONValue.self, forKey: .value)
        value = try json.value(kind: container.decode(String.self, forKey: .kind))
      }
    }

    let key_hex: String
    let cases: [Case]
  }

  private indirect enum JSONValue: Decodable {
    case bool(Bool), number(Double), string(String), array([JSONValue]), map([String: JSONValue])

    init(from decoder: any Decoder) throws {
      let container = try decoder.singleValueContainer()
      if let value = try? container.decode(Bool.self) {
        self = .bool(value)
      } else if let value = try? container.decode(Double.self) {
        self = .number(value)
      } else if let value = try? container.decode(String.self) {
        self = .string(value)
      } else if let value = try? container.decode([JSONValue].self) {
        self = .array(value)
      } else {
        self = .map(try container.decode([String: JSONValue].self))
      }
    }

    /// The attribute value, where only `kind` tells a float from an integer and bytes from text.
    func value(kind: String) throws -> AttributeValue {
      switch self {
      case .bool(let flag): return .bool(flag)
      case .number(let number):
        return kind.hasPrefix("float") ? .double(number) : .int(try #require(Int(exactly: number)))
      case .string(let text):
        return kind == "bytes" ? .bytes(Array(try #require(Data(base64Encoded: text)))) : .string(text)
      case .array(let items): return .array(try items.map { try $0.value(kind: kind) })
      case .map(let members): return .map(try members.mapValues { try $0.value(kind: kind) })
      }
    }
  }

  @Test func matchesTheSharedVectors() throws {
    let vectors = try Conformance.vectors("pii-hash", as: Vectors.self)
    let key = stride(from: 0, to: vectors.key_hex.count, by: 2).compactMap { offset in
      UInt8(vectors.key_hex.dropFirst(offset).prefix(2), radix: 16)
    }
    #expect(key.count == 32)
    #expect(vectors.cases.count > 25)
    for example in vectors.cases {
      #expect(example.value.canonicalText == Array(example.canonical.utf8), "\(example.name)")
      #expect(PIIHashKey(key).token(for: example.value) == example.token, "\(example.name)")
    }
  }

  /// RFC 4231's cases for keys shorter and longer than a block, and messages around a block's end.
  @Test func computesHMAC() {
    func hex(_ bytes: [UInt8]) -> String { bytes.map { String(format: "%02x", $0) }.joined() }
    #expect(
      hex(hmacSHA256(Array("what do ya want for nothing?".utf8), key: Array("Jefe".utf8)))
        == "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843")
    let long = Array("Test Using Larger Than Block-Size Key - Hash Key First".utf8)
    #expect(
      hex(hmacSHA256(long, key: [UInt8](repeating: 0xAA, count: 131)))
        == "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54")
  }

  @Test(arguments: [
    (0.0, "0"), (-0.0, "-0"), (1, "1"), (100_000, "100000"), (999_999, "999999"), (1_000_000, "1e+06"),
    (123_456_789, "1.23456789e+08"), (0.0001, "0.0001"), (0.00001234, "1.234e-05"), (1.5e300, "1.5e+300"),
    (-12.5, "-12.5"), (.nan, "NaN"), (.infinity, "+Inf"), (-.infinity, "-Inf"),
    (.leastNonzeroMagnitude, "5e-324"), (9_007_199_254_740_994, "9.007199254740994e+15"), (1e16, "1e+16"),
  ])
  func writesFloatsAsGoDoes(_ value: Double, _ want: String) {
    #expect(goFloat(value) == want)
  }

  /// Swift's own order puts the letter with a separate accent beside "e", and not after "z".
  @Test func ordersKeysByTheirBytes() {
    let map = AttributeValue.map(["\u{e9}": .int(1), "z": .int(2), "e\u{301}a": .int(3), "f": .int(4)])
    #expect(
      String(decoding: map.canonicalText, as: UTF8.self)
        == "{\"e\u{301}a\":\"3\",\"f\":\"4\",\"z\":\"2\",\"\u{e9}\":\"1\"}")
  }

  @Test func breaksALineSeparatorOnlyWhenItIsOne() {
    let text = AttributeValue.array([.string("\u{2028}\u{2027}\u{A8}\u{20A8}")])
    #expect(String(decoding: text.canonicalText, as: UTF8.self) == "[\"\\u2028\u{2027}\u{A8}\u{20A8}\"]")
  }
}

@Suite struct GoQuoteTests {
  @Test(arguments: [
    ("studio", "\"studio\""), ("it's \"x\" \\", "\"it's \\\"x\\\" \\\\\""), ("caf\u{e9}\t", "\"caf\u{e9}\\t\""),
    (" \u{07}", "\" \\a\""), ("x\u{85}", "\"x\\u0085\""), ("\u{FEFF}y", "\"\\ufeffy\""),
    ("\0\u{1b}\u{7f}", "\"\\x00\\x1b\\x7f\""), ("\u{E000}\u{10FFFF}\u{1F600}", "\"\\ue000\\U0010ffff\u{1F600}\""),
  ])
  func quotesText(_ text: String, _ want: String) {
    #expect(goQuote(text.utf8).utf8.elementsEqual(want.utf8))
  }

  @Test func trimsWhiteSpaceAsGoDoes() {
    func trim(_ text: String) -> String { String(decoding: goTrimSpace(Array(text.utf8)), as: UTF8.self) }
    #expect(trim(" studio\t\n") == "studio")
    #expect(trim("\u{3000}\u{2028}a b\u{A0}\u{85}") == "a b")
    #expect(trim("\u{FEFF}y") == "\u{FEFF}y")
    #expect(trim(" \u{2009}").isEmpty)
  }
}

@Suite struct AttributeValueTests {
  @Test func equalValuesHaveTheSameBytes() {
    let composed = AttributeValue.string("\u{e9}")
    let separate = AttributeValue.string("e\u{301}")
    for (left, right) in [
      (composed, separate), (.double(0.0), .double(-0.0)), (.array([composed]), .array([separate])),
      (.map(["a": composed]), .map(["a": separate])), (.map(["\u{e9}": .int(1)]), .map(["e\u{301}": .int(1)])),
      (.int(1), .double(1)), (.string("1"), .int(1)),
    ] {
      #expect(left != right)
      #expect(left == left && right == right)
    }
    #expect(Set((0..<100).map { _ in AttributeValue.double(.nan) }).count == 1)
    #expect(Set([composed, separate, composed]).count == 2)
    #expect(AttributeValue.map(["a": .int(1), "b": .bool(true)]) == .map(["b": .bool(true), "a": .int(1)]))
  }
}
