// The token that replaces personal data in the hash mode, and the text it hashes. One value gives one
// token on every signal and in every libo11y implementation. conformance/README.md describes both
// under pii-hash.json.

/// The secret key of ``PIIMode/hash(key:)``. Printing it shows no part of the key.
public struct PIIHashKey: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
  /// The fewest bytes setup accepts: the size of a SHA-256 result, so the key is never the weakest
  /// part of a token.
  public static let minimumByteCount = 32

  let bytes: [UInt8]

  /// Setup throws an error when `bytes` holds fewer than ``minimumByteCount`` bytes.
  public init(_ bytes: some Sequence<UInt8>) {
    self.bytes = Array(bytes)
  }

  public var description: String { "[REDACTED]" }
  public var debugDescription: String { description }
  public var customMirror: Mirror { Mirror(self, children: []) }

  /// Whether `text` has the form of a token.
  package static func isToken(_ text: String) -> Bool {
    let digits = text.utf8.dropFirst(tokenPrefix.utf8.count)
    return text.hasPrefix(tokenPrefix) && digits.count == 32 && digits.allSatisfy("0123456789abcdef".utf8.contains)
  }

  private static let tokenPrefix = "hmac-sha256:"

  /// The token of `value`: the first 16 bytes of the HMAC-SHA256 of its canonical text.
  func token(for value: AttributeValue) -> String {
    let digits = Array("0123456789abcdef".utf8)
    let mac = hmacSHA256(value.canonicalText, key: bytes).prefix(16)
    return Self.tokenPrefix
      + String(decoding: mac.flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 15)]] }, as: UTF8.self)
  }
}

extension AttributeValue {
  /// The text a token hashes. A scalar is its own text. An array or a map is JSON of its members'
  /// texts, with keys in byte order.
  var canonicalText: [UInt8] {
    if let scalar = canonicalScalar { return scalar }
    var walk = CanonicalWalk()
    walk.write(self, depth: 0)
    return walk.out
  }

  /// The canonical text of a scalar, and nil for an array or a map.
  fileprivate var canonicalScalar: [UInt8]? {
    switch self {
    case .string(let text): Array(text.utf8)
    case .bool(let flag): Array((flag ? "true" : "false").utf8)
    case .int(let number): Array(String(number).utf8)
    case .double(let number): Array(goFloat(number).utf8)
    case .bytes(let bytes): base64(bytes)
    case .array, .map: nil
    }
  }
}

/// Writes an array or a map as JSON in bounded work. A value past either bound is `truncated`.
private struct CanonicalWalk {
  static let maximumDepth = 16
  var budget = 2048
  var out: [UInt8] = []

  mutating func write(_ value: AttributeValue, depth: Int) {
    guard depth <= Self.maximumDepth, budget > 0 else { return writeString("truncated".utf8) }
    budget -= 1
    switch value {
    case .array(let elements):
      out.append(UInt8(ascii: "["))
      for (index, element) in elements.enumerated() {
        if index > 0 { out.append(UInt8(ascii: ",")) }
        write(element, depth: depth + 1)
      }
      out.append(UInt8(ascii: "]"))
    case .map(let members):
      out.append(UInt8(ascii: "{"))
      for (index, key) in members.keysInByteOrder().enumerated() {
        guard let member = members[key] else { continue }
        if index > 0 { out.append(UInt8(ascii: ",")) }
        writeString(key.utf8)
        out.append(UInt8(ascii: ":"))
        write(member, depth: depth + 1)
      }
      out.append(UInt8(ascii: "}"))
    default:
      writeString(value.canonicalScalar ?? [])
    }
  }

  /// Writes a JSON string with the escapes of Go's `encoding/json`, which include HTML's characters.
  mutating func writeString(_ text: some Sequence<UInt8>) {
    out.append(UInt8(ascii: "\""))
    let start = out.count
    for byte in text {
      switch byte {
      case UInt8(ascii: "\""), UInt8(ascii: "\\"): out += [UInt8(ascii: "\\"), byte]
      case 0x08: out += Array("\\b".utf8)
      case 0x0C: out += Array("\\f".utf8)
      case 0x0A: out += Array("\\n".utf8)
      case 0x0D: out += Array("\\r".utf8)
      case 0x09: out += Array("\\t".utf8)
      case 0..<0x20, UInt8(ascii: "<"), UInt8(ascii: ">"), UInt8(ascii: "&"):
        let hex = String(byte, radix: 16)
        out += Array(("\\u00" + (hex.count < 2 ? "0" : "") + hex).utf8)
      case 0xA8 where out.count - start >= 2 && out.suffix(2) == [0xE2, 0x80],
        0xA9 where out.count - start >= 2 && out.suffix(2) == [0xE2, 0x80]:
        // U+2028 and U+2029, which end a line in JavaScript.
        out.removeLast(2)
        out += Array((byte == 0xA8 ? "\\u2028" : "\\u2029").utf8)
      default: out.append(byte)
      }
    }
    out.append(UInt8(ascii: "\""))
  }
}

/// `bytes` in standard base64 with padding.
package func base64(_ bytes: [UInt8]) -> [UInt8] {
  let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".utf8)
  var out: [UInt8] = []
  out.reserveCapacity((bytes.count + 2) / 3 * 4)
  for start in stride(from: 0, to: bytes.count, by: 3) {
    let group = bytes[start..<min(start + 3, bytes.count)]
    let bits = group.reduce(0) { $0 << 8 | Int($1) } << (8 * (3 - group.count))
    for position in 0..<4 {
      out.append(position > group.count ? UInt8(ascii: "=") : alphabet[bits >> (18 - 6 * position) & 63])
    }
  }
  return out
}
