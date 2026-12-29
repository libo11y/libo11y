import CLibo11yCurl
import Foundation

/// A kind of telemetry.
enum Signal: String, CaseIterable, Sendable {
  case traces, metrics, logs
}

/// Where and how one signal is exported, from the `OTEL_EXPORTER_OTLP_*` variables. A variable of the signal,
/// such as `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, wins over the general one.
struct ExporterConfiguration: Sendable, Equatable {
  struct Header: Sendable, Equatable {
    let name: String
    let value: String
  }

  struct ClientCertificate: Sendable, Equatable {
    let certificate: String
    let key: String
  }

  var url: String
  var headers: [Header] = []
  var compresses = true
  /// How long one export may take, with everything that is tried again. In nanoseconds.
  var timeout: UInt64 = 10_000_000_000
  /// The file of the certificates that replace those of the system.
  var certificateAuthority: String?
  #if canImport(Darwin)
    /// What was in that file.
    var anchors: Anchors?
  #endif
  var clientCertificate: ClientCertificate?
  /// The proxy of the environment, for Linux. Apple platforms use the one of the system.
  var proxy: String?

  init(url: String) { self.url = url }

  /// Whether `text` repeats a header value or a query value, whole, or the beginning of a word in one. Both are
  /// often secrets.
  func repeatsSecret(_ text: String) -> Bool {
    let query = url.split(separator: "?", maxSplits: 1).dropFirst().joined()
    let raw = query.split(separator: "&").map { String($0.split(separator: "=", maxSplits: 1).last ?? "") }
    let values = headers.map(\.value) + raw + raw.compactMap(\.removingPercentEncoding)
    // Such as `Bearer` and what follows it. The second form keeps a secret whole that has such a sign in it.
    let words = [" \t:=;,\"'/+", " \t"].flatMap { signs in values.flatMap { $0.split { signs.contains($0) } } }
      .filter { $0.count >= 4 && !["bearer", "basic"].contains($0.lowercased()) }
    return words.contains { text.contains($0.prefix(8)) } || values.contains { Self.contains(text, $0) }
  }

  /// A short value, such as `1`, counts only where it stands alone.
  private static func contains(_ text: String, _ value: String) -> Bool {
    if value.isEmpty { return false }
    if value.count >= 4 { return text.contains(value) }
    var rest = text[...]
    while let range = rest.range(of: value) {
      let (before, after) = (text[..<range.lowerBound].last, text[range.upperBound...].first)
      if before?.isLetter != true, before?.isNumber != true, after?.isLetter != true, after?.isNumber != true {
        return true
      }
      rest = rest[rest.index(after: range.lowerBound)...]
    }
    return false
  }

  init(_ signal: Signal, _ variables: [String: String], report: (String) -> Void) throws(Libo11yError) {
    let reader = Reader(signal: signal, variables: variables)
    if let (variable, name) = reader.value("PROTOCOL"), name != "http/protobuf" {
      throw .unsupportedProtocol(variable: variable, name: name)
    }
    let endpoint = try Endpoint(signal, reader, report: report)
    url = endpoint.url
    if let (variable, list) = reader.value("HEADERS") {
      headers = Self.headers(list) { report("\(variable) has \($0)") }
    }
    if let (variable, name) = reader.value("COMPRESSION") {
      if name != "gzip", name != "none" { report("\(variable) is neither gzip nor none. Exports use gzip") }
      compresses = name != "none"
    }
    if let (variable, text) = reader.value("TIMEOUT") {
      if let milliseconds = Int(text), milliseconds > 0 {
        timeout = UInt64(min(milliseconds, Int(Int32.max))) * 1_000_000
      } else {
        report("\(variable) is not a positive number of milliseconds. An export may take 10 seconds")
      }
    }
    proxy = endpoint.proxy(variables)
    // Nothing reads the files for an endpoint without TLS, which another signal may have.
    guard endpoint.isSecure else { return }
    if let (variable, path) = reader.value("CERTIFICATE") {
      let blocks = try Self.certificates(variable, path)
      #if canImport(Darwin)
        guard let anchors = Anchors(blocks) else { throw .invalidCertificate(variable: variable, path: path) }
        self.anchors = anchors
      #else
        _ = blocks
      #endif
      certificateAuthority = path
    }
    if let (certificate, key) = try reader.clientCertificate() {
      #if canImport(Darwin)
        // No public API makes an identity from such files.
        throw .unsupportedClientCertificate(variable: certificate.variable)
      #else
        _ = try Self.certificates(certificate.variable, certificate.value)
        // OpenSSL takes the first key of the file, and would ask for its password on the terminal.
        guard let first = PEMBlock.read(key.value)?.first(where: { $0.label.hasSuffix("PRIVATE KEY") }),
          !first.isEncrypted, first.isSequence, first.isReadable(libo11y_is_private_key)
        else { throw .invalidCertificate(variable: key.variable, path: key.value) }
        clientCertificate = .init(certificate: certificate.value, key: key.value)
      #endif
    }
  }

  private static func certificates(_ variable: String, _ path: String) throws(Libo11yError) -> [PEMBlock] {
    let blocks = try blocks(variable, path) { $0.label.hasSuffix("CERTIFICATE") }
    #if os(Linux)
      guard blocks.allSatisfy({ $0.isReadable(libo11y_is_certificate) }) else {
        throw .invalidCertificate(variable: variable, path: path)
      }
    #endif
    return blocks
  }

  /// The blocks of the file that `isWanted` picks. It throws when there is none.
  private static func blocks(
    _ variable: String, _ path: String, _ isWanted: (PEMBlock) -> Bool
  ) throws(Libo11yError) -> [PEMBlock] {
    let blocks = PEMBlock.read(path)?.filter(isWanted) ?? []
    if blocks.isEmpty || !blocks.allSatisfy(\.isSequence) { throw .invalidCertificate(variable: variable, path: path) }
    return blocks
  }

  /// Headers that belong to the request itself.
  private static let ownHeaders: Set = [
    "accept-encoding", "connection", "content-encoding", "content-length", "content-type", "expect", "host",
    "transfer-encoding",
    "user-agent",
  ]

  /// Reads `name=value` pairs whose values have percent escapes. A pair that is no header is left out, and
  /// `report` hears its name but not its value, which is often a secret.
  private static func headers(_ list: String, report: (String) -> Void) -> [Header] {
    var headers: [Header] = []
    for pair in list.split(separator: ",") where !trimmed(String(pair)).isEmpty {
      let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      guard parts.count == 2 else {
        report("an entry without '='")
        continue
      }
      let name = trimmed(String(parts[0]))
      guard !name.isEmpty, name.utf8.allSatisfy(isTokenCharacter) else {
        report("an entry whose name is not one of a header")
        continue
      }
      // Anything else could end the header and begin another one.
      guard let value = String(parts[1]).removingPercentEncoding.map(trimmed),
        value.utf8.allSatisfy({ $0 == 0x09 || (0x20...0x7E).contains($0) })
      else {
        report("a value of \(name) that no header can have")
        continue
      }
      guard !ownHeaders.contains(name.lowercased()) else {
        report("the header \(name), which only libo11y sets")
        continue
      }
      headers.removeAll { $0.name.lowercased() == name.lowercased() }
      headers.append(.init(name: name, value: value))
    }
    return headers
  }

  private static func isTokenCharacter(_ byte: UInt8) -> Bool {
    isAlphanumeric(byte) || "!#$%&'*+-.^_`|~".utf8.contains(byte)
  }
}

/// Finds the variables of a signal.
private struct Reader {
  typealias Found = (variable: String, value: String)

  let signal: Signal
  let variables: [String: String]

  func value(_ name: String) -> Found? { specific(name) ?? general(name) }

  func specific(_ name: String) -> Found? { read("OTEL_EXPORTER_OTLP_\(signal.rawValue.uppercased())_\(name)") }

  func general(_ name: String) -> Found? { read("OTEL_EXPORTER_OTLP_\(name)") }

  /// A blank variable counts as unset.
  private func read(_ variable: String) -> Found? {
    let value = trimmed(variables[variable] ?? "")
    return value.isEmpty ? nil : (variable, value)
  }

  /// Both files come from the variables of the signal, or both from the general ones, because a certificate
  /// fits only its own key.
  func clientCertificate() throws(Libo11yError) -> (certificate: Found, key: Found)? {
    for read in [specific, general] {
      switch (read("CLIENT_CERTIFICATE"), read("CLIENT_KEY")) {
      case (let certificate?, let key?): return (certificate, key)
      case (let half?, nil), (nil, let half?): throw .incompleteClientCertificate(variable: half.variable)
      case (nil, nil): continue
      }
    }
    return nil
  }
}

/// The URL of a collector.
private struct Endpoint {
  let url: String
  let isSecure: Bool
  /// The name or address, in lower case and without brackets.
  private let host: String
  private let port: UInt16

  init(_ signal: Signal, _ reader: Reader, report: (String) -> Void) throws(Libo11yError) {
    let specific = reader.specific("ENDPOINT")
    let (variable, text) =
      specific ?? reader.general("ENDPOINT") ?? ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318")
    guard let parsed = ParsedURL(Array(text.utf8)), let authority = Self.split(parsed.host),
      ["http", "https"].contains(String(decoding: parsed.scheme, as: UTF8.self))
    else { throw .invalidEndpoint(variable: variable, endpoint: sanitizedEndpoint(text)) }
    if parsed.hasUser { report("\(variable) has a user name or password, which libo11y does not send") }
    isSecure = parsed.scheme.count == 5
    host = authority.host
    port = authority.port ?? (isSecure ? 443 : 80)

    var path = String(decoding: parsed.path, as: UTF8.self)
    if specific == nil { path += (path.hasSuffix("/") ? "" : "/") + "v1/\(signal.rawValue)" }
    if path.isEmpty { path = "/" }
    // Some collectors take their key in the query.
    let query = parsed.query.map { "?" + String(decoding: escapingQuery($0), as: UTF8.self) } ?? ""
    url =
      (isSecure ? "https" : "http") + "://" + String(decoding: parsed.escapedHost, as: UTF8.self) + path + query
  }

  /// Splits the port off. Returns nil for a port that cannot be, and for a name that no host can have. One that is
  /// not ASCII is among them, because each platform would look it up in its own way.
  private static func split(_ authority: [UInt8]) -> (host: String, port: UInt16?)? {
    guard authority.allSatisfy({ $0 > 0x20 && $0 < 0x7F }) else { return nil }
    let text = String(decoding: authority, as: UTF8.self)
    let name: Substring
    var rest: Substring
    if text.hasPrefix("["), let close = text.lastIndex(of: "]") {
      name = text[text.index(after: text.startIndex)..<close]
      rest = text[text.index(after: close)...]
    } else {
      name = text.prefix { $0 != ":" }
      guard name.utf8.allSatisfy({ isAlphanumeric($0) || "-._~!$&'()*+,;=".utf8.contains($0) }) else { return nil }
      rest = text[name.endIndex...]
    }
    guard !name.isEmpty, rest.first ?? ":" == ":" else { return nil }
    rest = rest.dropFirst()
    if rest.isEmpty { return (name.lowercased(), nil) }
    guard let port = UInt16(rest), port > 0 else { return nil }
    return (name.lowercased(), port)
  }

  /// The proxy that Go's HTTP client would use.
  func proxy(_ variables: [String: String]) -> String? {
    func value(_ name: String) -> String {
      [name, name.lowercased()].lazy.map { trimmed(variables[$0] ?? "") }.first { !$0.isEmpty } ?? ""
    }
    let proxy = value(isSecure ? "HTTPS_PROXY" : "HTTP_PROXY")
    // A CGI program gets the header `Proxy` of a request, which anybody can send, as HTTP_PROXY.
    guard !proxy.isEmpty, isSecure || variables["REQUEST_METHOD"] == nil else { return nil }
    return isExcluded(value("NO_PROXY")) ? nil : proxy
  }

  /// Whether `list`, the value of `NO_PROXY`, names this host. The host itself never has a proxy.
  private func isExcluded(_ list: String) -> Bool {
    let address = IPAddress(host)
    if host == "localhost" || address?.isLoopback == true { return true }
    for item in list.split(separator: ",") {
      var entry = trimmed(String(item)).lowercased()
      if entry.isEmpty { continue }
      if entry == "*" { return true }
      if let slash = entry.firstIndex(of: "/") {
        guard let network = IPAddress(String(entry[..<slash])), let bits = Int(entry[entry.index(after: slash)...])
        else { continue }
        if address?.isIn(network, bits: bits) == true { return true }
        continue
      }
      if IPAddress(entry) == nil, let (name, port) = Self.split(Array(entry.utf8)), let port {
        guard port == self.port else { continue }
        entry = name
      }
      if entry.hasPrefix("["), entry.hasSuffix("]") { entry = String(entry.dropFirst().dropLast()) }
      if let other = IPAddress(entry) {
        if other == address { return true }
        continue
      }
      if entry.hasPrefix("*.") { entry.removeFirst() }
      if entry.hasPrefix(".") ? host.hasSuffix(entry) : host == entry || host.hasSuffix("." + entry) { return true }
    }
    return false
  }
}

/// An address of either version.
private struct IPAddress: Equatable {
  private let bytes: [UInt8]

  init?(_ text: String) {
    var (four, six) = (in_addr(), in6_addr())
    if inet_pton(AF_INET, text, &four) == 1 {
      bytes = withUnsafeBytes(of: four) { Array($0) }
    } else if inet_pton(AF_INET6, String(text.prefix { $0 != "%" }), &six) == 1 {
      let all = withUnsafeBytes(of: six) { Array($0) }
      // An address of version 4 can be written as one of version 6.
      let isMapped = all.prefix(12) == [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xFF]
      bytes = isMapped ? Array(all.suffix(4)) : all
    } else {
      return nil
    }
  }

  var isLoopback: Bool {
    bytes.count == 4 ? bytes[0] == 127 : bytes.last == 1 && bytes.dropLast().allSatisfy { $0 == 0 }
  }

  func isIn(_ network: IPAddress, bits: Int) -> Bool {
    guard bytes.count == network.bytes.count, (0...bytes.count * 8).contains(bits) else { return false }
    return zip(bytes, network.bytes).enumerated().allSatisfy { index, pair in
      let kept = min(max(bits - index * 8, 0), 8)
      return (pair.0 ^ pair.1) & (kept == 0 ? 0 : 0xFF << UInt8(8 - kept)) == 0
    }
  }
}

/// Escapes what no query may have, and keeps the escapes that are there.
private func escapingQuery(_ query: [UInt8]) -> [UInt8] {
  let digits = Array("0123456789ABCDEF".utf8)
  return query.flatMap { byte in
    (0x21...0x7E).contains(byte) && !"\"<>".utf8.contains(byte)
      ? [byte] : [UInt8(ascii: "%"), digits[Int(byte >> 4)], digits[Int(byte & 15)]]
  }
}
