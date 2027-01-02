import Libo11yPolicy

extension Telemetry {
  /// W3C baggage: values that travel with a trace to every service it reaches.
  ///
  /// Every service that a request reaches can read baggage, also one of another company, and libo11y does
  /// not classify it. Keep personal data and secrets out of it.
  public struct Baggage: Sendable, Hashable, CustomStringConvertible {
    /// The most members baggage holds.
    public static let maximumCount = 64
    /// The most bytes its header takes.
    public static let maximumByteCount = 8192

    public struct Member: Sendable, Hashable {
      public let key: String
      public let value: String
      /// The properties after the value, as they are in the header. libo11y passes them on.
      public let properties: String

      /// The bytes it takes in the header.
      fileprivate var encoded: String {
        key + "=" + percentEncode(value) + (properties.isEmpty ? "" : ";" + properties)
      }
    }

    /// The members in the order they were added.
    public private(set) var members: [Member] = []
    /// Baggage of a grant that has ended counts as empty in the next one, also after a change to it.
    var provenance = Provenance()

    /// Baggage with no members.
    public init() {}

    /// Reads a `baggage` header. A malformed member is left out. Members past the 64th, or past 8192
    /// bytes, are left out too, and a header longer than that gives no members.
    public init(header: String) {
      _ = parse(header)
    }

    /// Returns true only when the entire original header is safe to keep verbatim.
    private mutating func parse(_ header: String) -> Bool {
      guard header.utf8.count <= Self.maximumByteCount else { return false }
      var size = 0
      var clean = true
      for item in header.utf8.split(separator: UInt8(ascii: ","), omittingEmptySubsequences: false) {
        guard members.count < Self.maximumCount else { return false }
        guard let member = Member(item) else { clean = false; continue }
        let index = members.firstIndex { $0.key == member.key }
        let length = member.encoded.utf8.count
        size += length - (index.map { members[$0].encoded.utf8.count } ?? 0)
        guard size + members.count - (index == nil ? 0 : 1) <= Self.maximumByteCount else { return false }
        if let index { members[index] = member } else { members.append(member) }
      }
      return clean
    }

    /// Joins the baggage of several headers. A later value replaces an earlier one with its key.
    init(headers: [String]) {
      guard headers.reduce(headers.count - 1, { $0 + $1.utf8.count }) <= Self.maximumByteCount else { return }
      for member in headers.flatMap({ Baggage(header: $0).members }) { insert(member) }
    }

    public var isEmpty: Bool { members.isEmpty }

    /// The value of `key`. Setting nil removes it.
    ///
    /// Setting has no effect when `key` is not a W3C token, which has only ASCII letters, digits and
    /// `!#$%&'*+-.^_`|~`, or when the baggage would pass its limits.
    public subscript(key: String) -> String? {
      get { members.first { $0.key == key }?.value }
      set {
        guard let newValue else { return members.removeAll { $0.key == key } }
        guard isToken(key.utf8) else { return }
        insert(Member(key: key, value: newValue, properties: ""))
      }
    }

    private mutating func insert(_ member: Member) {
      var changed = self
      if let index = members.firstIndex(where: { $0.key == member.key }) {
        changed.members[index] = member
      } else {
        changed.members.append(member)
      }
      guard changed.members.count <= Self.maximumCount,
        changed.description.utf8.count <= Self.maximumByteCount
      else { return }
      self = changed
    }

    /// The baggage with only the members whose key `isIncluded` accepts.
    func filter(_ isIncluded: (String) -> Bool) -> Baggage {
      var copy = self
      copy.members.removeAll { !isIncluded($0.key) }
      return copy
    }

    /// The text of the header.
    public var description: String { members.map(\.encoded).joined(separator: ",") }
  }
}

extension Telemetry.Baggage.Member {
  /// Reads one member of a header, or returns nil when it is malformed.
  fileprivate init?(_ item: Substring.UTF8View) {
    let parts = item.split(separator: UInt8(ascii: ";"), maxSplits: 1, omittingEmptySubsequences: false)
    guard let equals = parts[0].firstIndex(of: UInt8(ascii: "=")) else { return nil }
    let key = goTrimSpace(Array(parts[0][..<equals]))
    let raw = goTrimSpace(Array(parts[0][parts[0].index(after: equals)...]))
    guard isToken(key), let value = percentDecode(raw) else { return nil }
    let properties = parts.count < 2 ? [] : parts[1].split(separator: UInt8(ascii: ";"))
    guard properties.allSatisfy(isProperty) else { return nil }
    self.init(
      key: String(decoding: key, as: UTF8.self), value: value,
      properties: properties.map { String(decoding: $0, as: UTF8.self) }.joined(separator: ";"))
  }
}

/// Whether `text` is a property: `key` or `key=value`, with spaces or tabs around each part.
private func isProperty(_ text: Substring.UTF8View) -> Bool {
  func trim(_ part: Substring.UTF8View) -> [UInt8] {
    let isBlank: (UInt8) -> Bool = { $0 == UInt8(ascii: " ") || $0 == UInt8(ascii: "\t") }
    return Array(part.drop(while: isBlank).reversed().drop(while: isBlank).reversed())
  }
  let parts = text.split(separator: UInt8(ascii: "="), maxSplits: 1, omittingEmptySubsequences: false)
  return isToken(trim(parts[0])) && (parts.count < 2 || percentDecode(trim(parts[1])) != nil)
}

private func isToken(_ text: some Collection<UInt8>) -> Bool {
  !text.isEmpty
    && text.allSatisfy { byte in
      switch byte {
      case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
        UInt8(ascii: "0")...UInt8(ascii: "9"):
        true
      default: "!#$%&'*+-.^_`|~".utf8.contains(byte)
      }
    }
}

/// Whether a value can hold `byte` as it is.
private func isValueByte(_ byte: UInt8) -> Bool {
  switch byte {
  case 0x21, 0x23...0x2B, 0x2D...0x3A, 0x3C...0x5B, 0x5D...0x7E: true
  default: false
  }
}

private func percentEncode(_ text: String) -> String {
  let digits = Array("0123456789ABCDEF".utf8)
  var out: [UInt8] = []
  for byte in text.utf8 {
    if isValueByte(byte), byte != UInt8(ascii: "%") {
      out.append(byte)
    } else {
      out += [UInt8(ascii: "%"), digits[Int(byte >> 4)], digits[Int(byte & 15)]]
    }
  }
  return String(decoding: out, as: UTF8.self)
}

/// Both formats reject bad escapes and replace malformed UTF-8. A query also
/// allows literal separators inside a field and encodes spaces as plus signs.
func percentDecode(_ text: [UInt8], query: Bool = false) -> String? {
  var bytes: [UInt8] = []
  var index = 0
  while index < text.count {
    guard query || isValueByte(text[index]) else { return nil }
    if text[index] == UInt8(ascii: "%") {
      let digits = text[(index + 1)...].prefix(2)
      guard digits.count == 2, digits.allSatisfy({ isHexDigit($0) }),
        let byte = UInt8(String(decoding: digits, as: UTF8.self), radix: 16)
      else { return nil }
      bytes.append(byte)
      index += 3
    } else {
      bytes.append(query && text[index] == 43 ? 32 : text[index])
      index += 1
    }
  }
  var decoder = Unicode.UTF8.ForwardParser()
  var iterator = bytes.makeIterator()
  var out = String.UnicodeScalarView()
  while true {
    switch decoder.parseScalar(from: &iterator) {
    case .valid(let encoded): out.append(Unicode.UTF8.decode(encoded))
    case .error(let length): out += [Unicode.Scalar](repeating: "\u{FFFD}", count: length)
    case .emptyInput: return String(out)
    }
  }
}

private func isHexDigit(_ byte: UInt8) -> Bool { Unicode.Scalar(byte).properties.isASCIIHexDigit }

extension Telemetry.Baggage {
  /// A clean header travels verbatim, including duplicate keys and whitespace. After a
  /// parse error keep the first raw spelling of each winning member, in wire order.
  static func validHeader(_ header: String) -> String {
    var parsed = Self()
    if parsed.parse(header) { return header }
    guard !parsed.isEmpty else { return "" }
    // Compare the ASCII encodings. Swift string equality can equate distinct UTF-8 values.
    let winners = Dictionary(uniqueKeysWithValues: parsed.members.map { ($0.key, $0.encoded) })
    var kept: [String] = []
    var seen = Set<String>()
    for raw in header.utf8.split(separator: UInt8(ascii: ",")) {
      guard let member = Member(raw), let winner = winners[member.key] else { continue }
      if member.encoded == winner, seen.insert(member.key).inserted {
        kept.append(String(decoding: raw, as: UTF8.self))
      }
    }
    return kept.joined(separator: ",")
  }

  mutating func merge(_ other: Self) {
    guard !other.isEmpty, !other.provenance.isRetired else { return }
    // Measure replacements against the members that will stay. One replacement
    // can free the space needed by another, regardless of their wire order.
    let replaced = Set(other.members.map(\.key))
    members.removeAll { replaced.contains($0.key) }
    let retained = members.count
    for member in other.members { insert(member) }
    if members.count > retained { provenance.add(other.provenance) }
  }
}
