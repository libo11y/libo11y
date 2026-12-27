import Foundation
import Libo11y
import Testing

@testable import Libo11yRegistry

/// What a registry file gives, in the form of the conformance cases' `.want` files.
private func outcome(_ yaml: [UInt8]) -> String {
  do {
    let registry = try AppRegistry(yaml: yaml)
    return "ok \(registry.attributes.count) \(registry.namespace)"
  } catch {
    switch error {
    case .malformed(let kind, _, _): return "parse: \(kind.rawValue)"
    case .invalid(let violations): return violations.map(\.description).joined(separator: "\n")
    case .unreadable: return "\(error)"
    }
  }
}

private func outcome(_ yaml: String) -> String { outcome(Array(yaml.utf8)) }

private let header = "schema: libo11y.app-registry/v1\nnamespace: shop\n"

@Suite struct AppRegistryTests {
  @Test func matchesTheSharedCases() throws {
    let directory = Conformance.directory.appendingPathComponent("appregistry")
    let cases = try FileManager.default.contentsOfDirectory(atPath: directory.path)
      .filter { $0.hasSuffix(".yaml") }.map { String($0.dropLast(5)) }
    #expect(cases.count > 40)
    for name in cases {
      let yaml = try Conformance.data("appregistry/\(name).yaml")
      var want = Array(try Conformance.data("appregistry/\(name).want"))
      while want.last == 0x0A { want.removeLast() }
      #expect(Array(outcome(Array(yaml)).utf8) == want, "\(name)")
    }
  }

  @Test func readsEveryField() throws {
    let registry = try AppRegistry(
      yaml: header + """
        attributes:
          shop.z.last: {type: "int[]", sensitivity: secret, cardinality: bounded}
          shop.plan: {type: string, sensitivity: pii, cardinality: enum, values: [1.0, free, ~], brief: The plan.}
        """)
    let declared = try AppRegistry(
      namespace: "shop",
      attributes: [
        .init("shop.z.last", type: .ints, sensitivity: .secret, cardinality: .bounded),
        .init(
          "shop.plan", type: .string, sensitivity: .pii, cardinality: .enumerated, values: ["1.0", "free"],
          brief: "The plan."),
      ])
    #expect(registry == declared)
    #expect(registry.attributes.map(\.name) == ["shop.plan", "shop.z.last"])
  }

  @Test func comparesEveryField() {
    typealias Attribute = AppRegistry.Attribute
    func attribute(
      _ name: String = "shop.a", type: AppRegistry.ValueType = .string, sensitivity: Spec.Sensitivity = .public,
      cardinality: AppRegistry.Cardinality = .enumerated, values: [String] = ["\u{e9}"], brief: String = "\u{e9}"
    ) -> Attribute {
      Attribute(name, type: type, sensitivity: sensitivity, cardinality: cardinality, values: values, brief: brief)
    }
    let others = [
      attribute("shop.b"), attribute(type: .int), attribute(sensitivity: .secret), attribute(cardinality: .bounded),
      attribute(values: ["e\u{301}"]), attribute(values: []), attribute(brief: "e\u{301}"),
    ]
    for other in others { #expect(attribute() != other) }
    #expect(attribute() == attribute())
    #expect(Set(others + [attribute(), attribute()]).count == others.count + 1)
  }

  @Test func comparesValuesByTheirBytes() throws {
    let registries = try ["\u{e9}", "e\u{301}"].map { value in
      try AppRegistry(
        namespace: "shop",
        attributes: [
          .init("shop.a", type: .string, sensitivity: .public, cardinality: .enumerated, values: [value])
        ])
    }
    #expect(registries[0] != registries[1] && registries[0] == registries[0])
    #expect(Set(registries).count == 2)
  }

  @Test func readsAFile() throws {
    let file = Conformance.directory.appendingPathComponent("appregistry/valid.yaml")
    #expect(try !AppRegistry(contentsOf: file).attributes.isEmpty)
    let missing = Conformance.directory.appendingPathComponent("no-such-file.yaml")
    let error = #expect(throws: AppRegistryError.self) { try AppRegistry(contentsOf: missing) }
    #expect(error?.description.hasPrefix("reading application registry: ") == true)
  }

  @Test func checksARegistryDeclaredInCode() {
    let error = #expect(throws: AppRegistryError.self) {
      try AppRegistry(
        namespace: "http",
        attributes: [
          .init("shop.b", type: .string, sensitivity: .public, cardinality: .enumerated),
          .init("shop.a", type: .string, sensitivity: .public, cardinality: .bounded, values: ["x"]),
          .init("shop.a", type: .string, sensitivity: .pii, cardinality: .bounded),
        ])
    }
    guard case .invalid(let violations) = error else { return #expect(Bool(false), "\(String(describing: error))") }
    #expect(
      violations.map(\.rule) == [
        "libo11y_app_namespace_reserved", "libo11y_app_attr_outside_namespace", "libo11y_app_values_without_enum",
        "libo11y_app_attr_duplicate", "libo11y_app_attr_outside_namespace", "libo11y_app_attr_outside_namespace",
        "libo11y_app_enum_values_missing",
      ])
    #expect(violations.first?.attribute == nil)
    #expect(violations.last?.attribute == "shop.b")
  }

  @Test func saysWhereAFileIsWrong() {
    func message(_ yaml: String) -> String {
      let error = #expect(throws: AppRegistryError.self) { try AppRegistry(yaml: yaml) }
      return error?.description ?? ""
    }
    #expect(message("schema: x\n\"\\q\"\n") == "parsing application registry: line 2: found unknown escape character")
    #expect(
      message("schema: x\nschema: y\n")
        == "parsing application registry: line 2: mapping key \"schema\" already defined")
    #expect(message("# nothing\n") == "parsing application registry: application registry is empty")
  }
}

@Suite struct RegistryDecoderTests {
  @Test(arguments: [
    ("# nothing here\n", "empty"), ("schema: [libo11y\n", "syntax"), ("schema: a\nschema: b\n", "duplicate-key"),
    ("schema: a\nnamespaces: [x]\n", "unknown-key"), ("schema: [a]\n", "type"),
    ("schema: a\n---\n", "second-document"), ("schema: a\nschema: b\n---\n\"\\q\"\n", "syntax"),
    ("schema: [a]\nx: 1\nx: 2\n", "duplicate-key"), ("schema: [a]\nx: 1\n", "unknown-key"),
    ("x already defined: 1\n", "unknown-key"),
    ("schema: !!int client\n", "syntax"), ("a: &a [*a]\n", "unknown-key"), ("schema: &a [*a]\n", "type"),
    ("attributes: &a {x.y: *a}\n", "unknown-key"), ("attributes: {shop.a: &a {<<: *a}}\n", "syntax"),
    ("<<: [x]\n", "syntax"), ("schema: *nope\n", "syntax"), ("schema: !!binary '*'\n", "syntax"),
    ("a\u{0}b: 1\n", "syntax"), ("- a\n", "type"), ("{? [a] : 1}\n", "type"),
    ("? {a: 1, a: 2}\n: 1\n", "duplicate-key"),
  ])
  func namesTheProblem(_ yaml: String, _ kind: String) {
    #expect(outcome(yaml) == "parse: \(kind)")
  }

  @Test func mergesAndAliasesKeepWhatIsSet() throws {
    let registry = try AppRegistry(
      yaml: header + """
        attributes:
          shop.a: &a {type: string, sensitivity: public, cardinality: bounded, brief: from a}
          shop.b: {<<: *a, type: int}
          shop.c: {<<: [{sensitivity: pii}, *a]}
          shop.d: {<<: {<<: *a, type: double}, brief: own}
          shop.e: &e {<<: *a, type: boolean}
          shop.f: {<<: *e}
        """)
    let read = registry.attributes.map { "\($0.name) \($0.type) \($0.sensitivity) \($0.brief)" }
    #expect(
      read == [
        "shop.a string public from a", "shop.b int public from a", "shop.c string pii from a",
        "shop.d double public own",
        "shop.e boolean public from a", "shop.f boolean public from a",
      ])
  }

  @Test(
    arguments: [
      ("aGVsbG8=", "hello"), ("aGVs\nbG8=", "hello"), ("", ""), ("aGk=", "hi"), ("aGl=", "hi"), ("aA==", "h"),
      ("aGVsbG8", nil), ("aG=k", nil), ("a===", nil), ("aGk=aGk=", nil), ("aG k", nil), ("aGVssbG8=", nil),
      ("aGV8=", nil), ("====", nil),
    ] as [(String, String?)])
  func decodesBase64AsGoDoes(_ text: String, _ want: String?) {
    #expect(decodeBase64(Array(text.utf8)) == want.map { Array($0.utf8) })
  }

  /// Go keeps bytes that are not text. A Swift string would show different ones.
  @Test func refusesBytesThatAreNotText() {
    let yaml = header + "attributes: {shop.a: {type: int, sensitivity: public, cardinality: enum, values: ["
    #expect(outcome(yaml + "!!binary w6k=, e\u{301}]}}") == "ok 1 shop")
    #expect(outcome(yaml + "!!binary /w==, !!binary /g==]}}") == "parse: syntax")
  }

  @Test func aSmallFileCannotGrow() {
    let long = String(repeating: "x", count: 50_000)
    let attribute = "{type: string, sensitivity: public, cardinality: bounded, brief: "
    var aliases = header + "attributes:\n  shop.a: \(attribute)&a \(long)}\n"
    for index in 0..<100 { aliases += "  shop.b\(index): \(attribute)*a}\n" }
    #expect(outcome(aliases) == "parse: syntax")

    // The text of a list counts too, and a comment gives no room.
    let list = "{type: string, sensitivity: public, cardinality: enum, values: "
    var lists = header + "attributes:\n  shop.a: \(list)&a [\(long)]}\n"
    for index in 0..<25 { lists += "  shop.b\(index): \(list)*a}\n" }
    #expect(outcome(lists) == "parse: syntax")
    #expect(outcome(lists + "# " + String(repeating: "x", count: 2_000_000)) == "parse: syntax")

    let tags = [String](repeating: "!a!b c", count: 100).joined(separator: ", ")
    #expect(outcome("%TAG !a! \(long)\n--- [\(tags)]\n") == "parse: syntax")

    // Short names count with everything around them.
    let short = [String](repeating: "x", count: 50_000).joined(separator: ", ")
    let many = #expect(throws: AppRegistryError.self) {
      try AppRegistry(
        yaml: header + "attributes: {shop.a: {type: int, sensitivity: public, cardinality: enum, values: [\(short)]}}")
    }
    #expect((1 << 20..<(1 << 20) + 200).contains(many?.description.utf8.count ?? 0))

    // Each message repeats the name.
    let values = [String](repeating: "x", count: 2_000).joined(separator: ", ")
    let fields = "type: string, sensitivity: public, cardinality: enum, values: [\(values)]"
    let repeated = #expect(throws: AppRegistryError.self) {
      try AppRegistry(yaml: header + "attributes:\n  ? shop.\(long)\n  : {\(fields)}\n")
    }
    #expect((1_000_000..<1_300_000).contains(repeated?.description.utf8.count ?? 0))

    // Each message repeats the namespace.
    let names = (0..<2_000).map { "  a\($0): {}\n" }.joined()
    let error = #expect(throws: AppRegistryError.self) {
      try AppRegistry(yaml: "namespace: \(long)\nattributes:\n\(names)")
    }
    #expect((1_000_000..<1_300_000).contains(error?.description.utf8.count ?? 0))
  }

  /// The handle `!a!` has 3 bytes, so each of the 1,024 tags adds 1,024 bytes.
  @Test(arguments: [(1_027, "ok 1 shop"), (1_028, "parse: syntax")])
  func tagPrefixesMayAddAMebibyte(_ length: Int, _ want: String) {
    let values = (0..<1_024).map { "!a!b v\($0)" }.joined(separator: ", ")
    #expect(
      outcome(
        "%TAG !a! \(String(repeating: "x", count: length))\n---\n" + header
          + "attributes: {shop.a: {type: int, sensitivity: public, cardinality: enum, values: [\(values)]}}\n") == want)
  }

  /// In UTF-16 this text is shorter than in UTF-8, and only aliases use up the limit.
  @Test func aLongTextWithoutAliasesIsFine() {
    let brief = String(repeating: "\u{732B}", count: 1_100_000)
    let yaml =
      header + "attributes: {shop.a: {type: int, sensitivity: public, cardinality: bounded, brief: \(brief)}}\n"
    #expect(outcome([0xFF, 0xFE] + yaml.utf16.flatMap { [UInt8($0 & 0xFF), UInt8($0 >> 8)] }) == "ok 1 shop")
  }

  /// The names that a merge leaves out are those of its own mapping, not of the values inside it.
  @Test func aMergeOfTheWholeRegistryReadsItsAttributes() {
    #expect(
      outcome(
        """
        namespace: shop
        <<:
          schema: libo11y.app-registry/v1
          namespace: other
          attributes:
            shop.schema: {type: string, sensitivity: public, cardinality: bounded}
            shop.b: {type: string, sensitivity: public, cardinality: bounded}
        """) == "ok 2 shop")
  }

  @Test(arguments: ["\n", "\r", "\r\n", "\u{85}", "\u{2028}", "\u{2029}"])
  func countsEveryLineEnding(_ ending: String) {
    func line(_ yaml: [UInt8]) -> Int? {
      let error = #expect(throws: AppRegistryError.self) { try AppRegistry(yaml: yaml) }
      if case .malformed(_, let line, _) = error { return line }
      return nil
    }
    // The first stops in the reader and the second in the scanner.
    for bad in ["b: \u{1}", "b: \"\\q\""] {
      let yaml = "a: x" + ending + bad
      #expect(line(Array(yaml.utf8)) == 2)
      #expect(line([0xFF, 0xFE] + yaml.utf16.flatMap { [UInt8($0 & 0xFF), UInt8($0 >> 8)] }) == 2)
    }
  }

  /// yaml.v3 compares how two keys are written, so a key that repeats another through an alias replaces
  /// it. Go's libo11y reads this file the same way.
  @Test func aKeyThatRepeatsThroughAnAliasReplaces() throws {
    let registry = try AppRegistry(
      yaml: header + """
        attributes:
          &a shop.id: {type: int, sensitivity: secret, cardinality: bounded}
          *a : {type: int, sensitivity: public, cardinality: bounded}
        """)
    #expect(registry.attributes.map(\.sensitivity) == [.public])
  }

  @Test func readsUTF16AndAByteOrderMark() {
    let yaml =
      header + "attributes: {shop.a: {type: int, sensitivity: public, cardinality: bounded, brief: \u{1F600}}}\n"
    #expect(outcome([0xEF, 0xBB, 0xBF] + Array(yaml.utf8)) == "ok 1 shop")
    let units = Array(yaml.utf16)
    #expect(outcome([0xFF, 0xFE] + units.flatMap { [UInt8($0 & 0xFF), UInt8($0 >> 8)] }) == "ok 1 shop")
    #expect(outcome([0xFE, 0xFF] + units.flatMap { [UInt8($0 >> 8), UInt8($0 & 0xFF)] }) == "ok 1 shop")
    #expect(outcome([0xFF, 0xFE, 0x00, 0xDC]) == "parse: syntax")
    #expect(outcome([0xFF, 0xFE, 0x61]) == "parse: syntax")
    #expect(outcome([0x61, 0xFF]) == "parse: syntax")
  }

  @Test(arguments: [
    ("", "!!null"), ("~", "!!null"), ("yes", "!!str"), ("True", "!!bool"), ("1_000", "!!int"), ("0x1F", "!!int"),
    ("0b-101", "!!int"), ("-0b101", "!!int"), ("-0o7", "!!int"), ("017", "!!int"), ("09", "!!float"),
    ("18446744073709551615", "!!int"), ("18446744073709551616", "!!float"), ("+18446744073709551615", "!!float"),
    ("-9223372036854775808", "!!int"), (".5_5", "!!float"), (".5e999", "!!str"), ("1e999", "!!str"), (".Nan", "!!str"),
    ("+.inf", "!!float"), ("2001-12-14", "!!timestamp"), ("2001-12-14t21:59:43.10-05:00", "!!timestamp"),
    ("2001-12-14  1:2:3", "!!timestamp"), ("2001-02-29", "!!str"), ("2001-1-1T24:00:00Z", "!!str"),
    ("2001-1-1T1:2:3", "!!str"), ("<<", "!!str"), ("0x", "!!str"),
  ])
  func resolvesPlainText(_ plain: String, _ tag: String) {
    #expect(resolveYAML(tag: [], Array(plain.utf8)).map { text($0.tag) } == tag)
  }

  @Test func aTagMustFitItsText() {
    func fits(_ tag: String, _ text: String) -> Bool { resolveYAML(tag: Array(tag.utf8), Array(text.utf8)) != nil }
    #expect(fits("!!float", "1") && fits("tag:yaml.org,2002:int", "1") && fits("!custom", "x") && fits("!!str", "1"))
    #expect(!fits("!!float", "18446744073709551615") && !fits("!!bool", "yes") && !fits("!!timestamp", "2001-02-30"))
  }

  /// Apple gives a secondary thread 512 KiB of stack.
  @Test func deepFilesNeverOverflowASmallStack() {
    func inSmallThread(_ yaml: String) -> String {
      let result = Mailbox()
      let thread = Thread { result.put(outcome(yaml)) }
      thread.stackSize = 512 * 1024
      thread.start()
      return result.take()
    }
    func merges(_ depth: Int) -> String {
      header + "attributes:\n  shop.x: " + String(repeating: "{<<: ", count: depth)
        + "{type: string, sensitivity: public, cardinality: bounded}" + String(repeating: "}", count: depth)
    }
    #expect(inSmallThread(merges(9_000)) == "ok 1 shop")
    let brackets = String(repeating: "[", count: 9_000) + String(repeating: "]", count: 9_000)
    #expect(inSmallThread("schema: " + brackets) == "parse: type")
    #expect(inSmallThread(String(repeating: "[", count: 20_000)) == "parse: syntax")
    #expect(inSmallThread(String(repeating: "- ", count: 20_000)) == "parse: syntax")
  }

  @Test func aliasesCannotMakeALongFile() {
    var yaml = "schema: &a0 [x, x, x, x, x, x, x, x, x, x]\n"
    for level in 1...9 {
      let items = [String](repeating: "*a\(level - 1)", count: 10).joined(separator: ", ")
      yaml += "k\(level): &a\(level) [\(items)]\n"
    }
    #expect(outcome(yaml) == "parse: unknown-key")
    // One attribute that merges the levels below it again and again.
    yaml = header + "attributes:\n  shop.x0: &a0 {type: int}\n"
    for level in 1...9 {
      let items = [String](repeating: "*a\(level - 1)", count: 10).joined(separator: ", ")
      yaml += "  shop.x\(level): &a\(level) {<<: [\(items)]}\n"
    }
    #expect(outcome(yaml) == "parse: syntax")
  }
}

/// Hands one value from a thread to another.
private final class Mailbox: @unchecked Sendable {
  private let condition = NSCondition()
  private var value: String?

  func put(_ new: String) {
    condition.withLock { value = new }
    condition.signal()
  }

  func take() -> String {
    condition.withLock {
      while value == nil { condition.wait() }
      return value ?? ""
    }
  }
}
