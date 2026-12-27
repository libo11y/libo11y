// What a scalar's text means, as gopkg.in/yaml.v3 resolves it (resolve.go): YAML 1.2's core schema, with
// some forms of YAML 1.1. Only the kind of a value matters to a registry, so nothing here returns one.

/// A tag in its short form, such as `!!int`.
enum YAMLTag {
  static let string = Array("!!str".utf8)
  static let null = Array("!!null".utf8)
  static let bool = Array("!!bool".utf8)
  static let int = Array("!!int".utf8)
  static let float = Array("!!float".utf8)
  static let timestamp = Array("!!timestamp".utf8)
  static let sequence = Array("!!seq".utf8)
  static let mapping = Array("!!map".utf8)
  static let binary = Array("!!binary".utf8)
  static let merge = Array("!!merge".utf8)
  /// The tag `!`, which means that a node has none.
  static let none = Array("!".utf8)

  private static let all = [string, null, bool, int, float, timestamp, sequence, mapping, binary, merge]
  private static let longPrefix = Array("tag:yaml.org,2002:".utf8)

  /// `tag:yaml.org,2002:int` as `!!int`. Any other tag stays as it is.
  static func short(_ tag: [UInt8]) -> [UInt8] {
    guard tag.starts(with: longPrefix) else { return tag }
    let short = Array("!!".utf8) + Array(tag.dropFirst(longPrefix.count))
    return all.contains(short) ? short : tag
  }
}

/// What a scalar resolves to.
enum YAMLScalarKind {
  case null, bool, int, uint, float, timestamp
  /// Everything a Go `interface{}` holds as a string, which includes `!!binary` and unknown tags.
  case string
}

/// Resolves `text` under `tag`, which can be empty. Returns nil when the text does not fit the tag.
func resolveYAML(tag longTag: [UInt8], _ text: [UInt8]) -> (kind: YAMLScalarKind, tag: [UInt8])? {
  let tag = YAMLTag.short(longTag)
  let known = [[], YAMLTag.string, YAMLTag.bool, YAMLTag.int, YAMLTag.float, YAMLTag.null, YAMLTag.timestamp]
  guard known.contains(tag) else { return (.string, tag) }
  if tag == YAMLTag.string { return (.string, tag) }

  let kind = classify(text, allowTimestamp: tag.isEmpty || tag == YAMLTag.timestamp)
  let found =
    switch kind {
    case .null: YAMLTag.null
    case .bool: YAMLTag.bool
    case .int, .uint: YAMLTag.int
    case .float: YAMLTag.float
    case .timestamp: YAMLTag.timestamp
    case .string: YAMLTag.string
    }
  if tag.isEmpty || tag == found { return (kind, found) }
  // !!float takes a signed integer.
  if tag == YAMLTag.float, kind == .int { return (.float, tag) }
  return nil
}

private func classify(_ text: [UInt8], allowTimestamp: Bool) -> YAMLScalarKind {
  guard let first = text.first else { return .null }
  // The longest of these has 5 characters.
  switch String(decoding: text.prefix(6), as: UTF8.self) {
  case "true", "True", "TRUE", "false", "False", "FALSE": return .bool
  case "~", "null", "Null", "NULL": return .null
  case ".nan", ".NaN", ".NAN", ".inf", ".Inf", ".INF", "+.inf", "+.Inf", "+.INF", "-.inf", "-.Inf", "-.INF":
    return .float
  default: break
  }
  switch first {
  case UInt8(ascii: "."): return isFiniteFloat(text) ? .float : .string
  case UInt8(ascii: "+"), UInt8(ascii: "-"), UInt8(ascii: "0")...UInt8(ascii: "9"): break
  default: return .string
  }
  if allowTimestamp, isTimestamp(text) { return .timestamp }
  let plain = text.filter { $0 != UInt8(ascii: "_") }
  if let kind = integerKind(plain[...], radix: nil) { return kind }
  if isDecimalFloat(plain), isFiniteFloat(plain) { return .float }
  // yaml.v3 tries these prefixes again with whatever Go's parser accepts after them, so 0b-1 is a number.
  for (prefix, radix) in [("0b", 2), ("0o", 8)] as [(String, UInt64)] {
    if plain.starts(with: prefix.utf8) { return integerKind(plain.dropFirst(2), radix: radix) ?? .string }
    if plain.starts(with: ("-" + prefix).utf8) {
      let digits = [UInt8(ascii: "-")] + plain.dropFirst(3)
      return integerKind(digits[...], radix: radix) == .int ? .int : .string
    }
  }
  return .string
}

/// Whether Go's `strconv.ParseInt` or `ParseUint` reads `text`. Without a radix, a prefix such as `0x`
/// gives it, and a leading 0 means octal.
private func integerKind(_ text: ArraySlice<UInt8>, radix: UInt64?) -> YAMLScalarKind? {
  var digits = text
  let sign = digits.first.flatMap { [UInt8(ascii: "+"), UInt8(ascii: "-")].contains($0) ? $0 : nil }
  if sign != nil { digits = digits.dropFirst() }
  guard let magnitude = unsigned(digits, radix: radix) else { return nil }
  if sign == UInt8(ascii: "-") { return magnitude <= 1 << 63 ? .int : nil }
  if magnitude < 1 << 63 { return .int }
  return sign == nil ? .uint : nil
}

private func unsigned(_ text: ArraySlice<UInt8>, radix: UInt64?) -> UInt64? {
  guard let first = text.first else { return nil }
  var digits = text
  var base = radix ?? 10
  if radix == nil, first == UInt8(ascii: "0") {
    switch text.count >= 3 ? text[text.startIndex + 1] | 0x20 : 0 {
    case UInt8(ascii: "b"): base = 2
    case UInt8(ascii: "o"): base = 8
    case UInt8(ascii: "x"): base = 16
    default: base = 0
    }
    digits = text.dropFirst(base == 0 ? 1 : 2)
    if base == 0 { base = 8 }
  }
  var value: UInt64 = 0
  for byte in digits {
    let digit: UInt64
    switch byte {
    case UInt8(ascii: "0")...UInt8(ascii: "9"): digit = UInt64(byte - UInt8(ascii: "0"))
    case UInt8(ascii: "a")...UInt8(ascii: "z"): digit = UInt64(byte - UInt8(ascii: "a")) + 10
    case UInt8(ascii: "A")...UInt8(ascii: "Z"): digit = UInt64(byte - UInt8(ascii: "A")) + 10
    default: return nil
    }
    let (product, tooLarge) = value.multipliedReportingOverflow(by: base)
    let (sum, overflows) = product.addingReportingOverflow(digit)
    if digit >= base || tooLarge || overflows { return nil }
    value = sum
  }
  return value
}

/// Reads parts of `text` from the front.
private struct Cursor {
  var rest: ArraySlice<UInt8>

  init(_ text: [UInt8]) { rest = text[...] }

  mutating func take(_ characters: String) -> UInt8? {
    guard let first = rest.first, characters.utf8.contains(first) else { return nil }
    rest = rest.dropFirst()
    return first
  }

  /// Takes at most `limit` digits and returns their value, or nil when there is none. The value is only
  /// right for a small `limit`.
  mutating func number(_ limit: Int = .max) -> Int? {
    var value: Int?
    var count = 0
    while count < limit, let digit = take("0123456789") {
      value = ((value ?? 0) &* 10) &+ Int(digit - UInt8(ascii: "0"))
      count += 1
    }
    return value
  }
}

/// yaml.v3's pattern for a float: `^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$`.
private func isDecimalFloat(_ text: [UInt8]) -> Bool {
  var cursor = Cursor(text)
  _ = cursor.take("+-")
  let hasWhole = cursor.number() != nil
  let hasPoint = cursor.take(".") != nil
  let hasFraction = hasPoint && cursor.number() != nil
  guard hasWhole || hasFraction else { return false }
  if cursor.take("eE") != nil {
    _ = cursor.take("+-")
    guard cursor.number() != nil else { return false }
  }
  return cursor.rest.isEmpty
}

/// Whether Go's `strconv.ParseFloat` reads `text`, which starts with a '.' or matches `isDecimalFloat`.
/// Go takes an underscore between two digits, and refuses a number that is too large.
private func isFiniteFloat(_ text: [UInt8]) -> Bool {
  func isDigit(_ byte: UInt8) -> Bool { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) }
  for (index, byte) in text.enumerated() where byte == UInt8(ascii: "_") {
    guard index > 0, index + 1 < text.count, isDigit(text[index - 1]), isDigit(text[index + 1]) else { return false }
  }
  let plain = text.filter { $0 != UInt8(ascii: "_") }
  guard isDecimalFloat(plain), let value = Double(String(decoding: plain, as: UTF8.self)) else { return false }
  return value.isFinite
}

/// Whether yaml.v3 reads `text` as a time: a date alone, or with a time of day after `T`, `t` or a space.
/// The checks are those of Go's `time.Parse`.
private func isTimestamp(_ text: [UInt8]) -> Bool {
  var cursor = Cursor(text)
  let start = cursor.rest.count
  guard let year = cursor.number(4), start - cursor.rest.count == 4, cursor.take("-") != nil,
    let month = cursor.number(2), (1...12).contains(month), cursor.take("-") != nil,
    let day = cursor.number(2)
  else { return false }
  let isLeap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
  let days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  guard (1...days).contains(day) else { return false }
  if cursor.rest.isEmpty { return true }

  let hasZone = cursor.take("Tt") != nil
  if !hasZone {
    guard cursor.take(" ") != nil else { return false }
    while cursor.take(" ") != nil {}
  }
  guard let hour = cursor.number(2), hour < 24, cursor.take(":") != nil,
    let minute = cursor.number(2), minute < 60, cursor.take(":") != nil,
    let second = cursor.number(2), second < 60
  else { return false }
  if cursor.take(".,") != nil, cursor.number() == nil { return false }
  if hasZone, cursor.take("Z") == nil {
    guard cursor.take("+-") != nil, cursor.rest.count == 5, let hours = cursor.number(2), hours <= 24,
      cursor.rest.count == 3, cursor.take(":") != nil, let minutes = cursor.number(2), minutes <= 60
    else { return false }
  }
  return cursor.rest.isEmpty
}
