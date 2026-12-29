#if canImport(Darwin)
  import Darwin
#else
  import Glibc
#endif

/// How the startup summary shows an endpoint: without user information, query and fragment.
///
/// Anything ambiguous is `unparseable`, so a password is never shown. The text is what Go's `net/url`
/// writes (conformance/vectors/endpoint-sanitize.json). Foundation's parser changes more of a URL.
func sanitizedEndpoint(_ endpoint: String) -> String {
  let withheld = "unparseable"
  let hasScheme = endpoint.contains("://")
  let text = Array(((hasScheme ? "" : "//") + endpoint).utf8)
  guard let url = ParsedURL(text) else { return withheld }
  // A '/', '?' or '#' in a password ends the host part early, and what follows would look like a path. So
  // an '@' anywhere but after the user information withholds everything.
  let count = text.count { $0 == UInt8(ascii: "@") }
  guard count == (url.hasUser ? 1 : 0) else { return withheld }
  let rest = String(decoding: url.escapedHost + url.path, as: UTF8.self)
  guard !rest.contains("@") else { return withheld }
  let scheme = url.scheme.isEmpty ? "" : String(decoding: url.scheme, as: UTF8.self) + ":"
  return hasScheme ? scheme + "//" + rest : rest
}

private enum URLPart { case path, host, zone, user }

/// The parts of a URL with a host, as Go 1.26 parses it.
struct ParsedURL {
  private(set) var scheme: [UInt8] = []
  private(set) var hasUser = false
  /// The name or address and the port, without escapes.
  private(set) var host: [UInt8] = []
  /// With its escapes.
  private(set) var path: [UInt8] = []
  /// What follows the first `?`, as it was written.
  private(set) var query: [UInt8]?

  init?(_ text: [UInt8]) {
    var rest = text[...]
    if let hash = rest.firstIndex(of: UInt8(ascii: "#")) {
      guard unescape(rest[(hash + 1)...], .path) != nil else { return nil }
      rest = rest[..<hash]
    }
    guard !rest.contains(where: { $0 < 0x20 || $0 == 0x7F }) else { return nil }
    if let mark = rest.firstIndex(of: UInt8(ascii: "?")) {
      query = Array(rest[(mark + 1)...])
      rest = rest[..<mark]
    }
    let slashes = Array("//".utf8)
    if !rest.starts(with: slashes) {
      guard let colon = rest.firstIndex(of: UInt8(ascii: ":")) else { return nil }
      scheme = rest[..<colon].map { (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains($0) ? $0 | 0x20 : $0 }
      let isScheme = scheme.enumerated().allSatisfy { index, byte in
        (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(byte)
          || index > 0 && ((UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) || "+-.".utf8.contains(byte))
      }
      rest = rest[(colon + 1)...]
      guard !scheme.isEmpty, isScheme, rest.starts(with: slashes) else { return nil }
    }
    rest = rest.dropFirst(2)
    let slash = rest.firstIndex(of: UInt8(ascii: "/")) ?? rest.endIndex
    var authority = rest[..<slash]
    if let at = authority.lastIndex(of: UInt8(ascii: "@")) {
      guard Self.isUserInformation(authority[..<at]) else { return nil }
      hasUser = true
      authority = authority[(at + 1)...]
    }
    guard let host = Self.host(authority, scheme), !host.isEmpty else { return nil }
    self.host = host

    let written = Array(rest[slash...])
    guard let decoded = unescape(written[...], .path) else { return nil }
    let canonical = escape(decoded, .path)
    // Go keeps a path as it was written when every byte in it is allowed there.
    let isAllowed = written.allSatisfy { "!$&'()*+,;=:@[]%".utf8.contains($0) || !needsEscape($0, .path) }
    path = isAllowed ? written : canonical
  }

  /// The host and the port with escapes, as they stand in a URL.
  var escapedHost: [UInt8] { escape(host, .host) }

  private static func isUserInformation(_ text: ArraySlice<UInt8>) -> Bool {
    text.allSatisfy { isAlphanumeric($0) || "-._:~!$&'()*+,;=%@".utf8.contains($0) }
      && unescape(text, .user) != nil
  }

  /// A name or an address with an optional port, without its escapes.
  private static func host(_ text: ArraySlice<UInt8>, _ scheme: [UInt8]) -> [UInt8]? {
    func isPort(_ text: ArraySlice<UInt8>) -> Bool {
      text.first.map { $0 == UInt8(ascii: ":") } ?? true
        && text.dropFirst().allSatisfy { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }
    }
    if let open = text.lastIndex(of: UInt8(ascii: "[")) {
      guard open == text.startIndex, let close = text.lastIndex(of: UInt8(ascii: "]")), isPort(text[(close + 1)...])
      else { return nil }
      let address = text[(open + 1)..<close]
      // An escaped percent sign starts the zone of an address.
      let zone = address.indices.first { address[$0...].starts(with: "%25".utf8) } ?? address.endIndex
      guard let name = unescape(address[..<zone], .host), let zoneName = unescape(address[zone...], .zone),
        isIPv6(name), zoneName.count != 1
      else { return nil }
      return [UInt8(ascii: "[")] + name + zoneName + Array(text[close...])
    }
    if let first = text.firstIndex(of: UInt8(ascii: ":")), let last = text.lastIndex(of: UInt8(ascii: ":")) {
      let isHTTP = scheme.elementsEqual("http".utf8) || scheme.elementsEqual("https".utf8)
      guard isPort(text[(isHTTP ? first : last)...]) else { return nil }
    }
    return unescape(text, .host)
  }

  private static func isIPv6(_ address: [UInt8]) -> Bool {
    var parsed = in6_addr()
    return inet_pton(AF_INET6, String(decoding: address, as: UTF8.self), &parsed) == 1
  }
}

func isAlphanumeric(_ byte: UInt8) -> Bool {
  switch byte {
  case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
    UInt8(ascii: "0")...UInt8(ascii: "9"):
    true
  default: false
  }
}

/// Whether Go escapes `byte` in a part of a URL.
private func needsEscape(_ byte: UInt8, _ part: URLPart) -> Bool {
  if isAlphanumeric(byte) || "-_.~".utf8.contains(byte) { return false }
  switch part {
  case .path: return !"$&+,/:;=@".utf8.contains(byte)
  case .host, .zone: return !"!$&'()*+,;=:[]<>\"".utf8.contains(byte)
  case .user: return !"$&+,;=".utf8.contains(byte)
  }
}

private func escape(_ text: [UInt8], _ part: URLPart) -> [UInt8] {
  let digits = Array("0123456789ABCDEF".utf8)
  return text.flatMap {
    needsEscape($0, part) ? [UInt8(ascii: "%"), digits[Int($0 >> 4)], digits[Int($0 & 15)]] : [$0]
  }
}

/// Decodes the escapes of `text`, or returns nil when one is malformed or stands for a byte that Go does
/// not allow in that part.
private func unescape(_ text: ArraySlice<UInt8>, _ part: URLPart) -> [UInt8]? {
  var out: [UInt8] = []
  var rest = text
  while let byte = rest.first {
    guard byte == UInt8(ascii: "%") else {
      if part == .host || part == .zone, byte < 0x80, needsEscape(byte, part) { return nil }
      out.append(byte)
      rest = rest.dropFirst()
      continue
    }
    let digits = rest.dropFirst().prefix(2)
    guard digits.count == 2, digits.allSatisfy({ Unicode.Scalar($0).properties.isASCIIHexDigit }),
      let value = UInt8(String(decoding: digits, as: UTF8.self), radix: 16)
    else { return nil }
    let isPercent = value == UInt8(ascii: "%")
    if part == .host, value < 0x80, !isPercent { return nil }
    if part == .zone, !isPercent, value != 0x20, needsEscape(value, .host) { return nil }
    out.append(value)
    rest = rest.dropFirst(3)
  }
  return out
}
