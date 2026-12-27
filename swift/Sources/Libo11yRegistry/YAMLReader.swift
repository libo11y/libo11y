import Libo11yPolicy

// The YAML reader follows gopkg.in/yaml.v3, which Go's libo11y reads registries with, so every
// implementation accepts the same files. It is a port of the Zig implementation's reader in zig/src/yaml.

/// Why a file is not a registry.
struct YAMLError: Error {
  var kind: AppRegistryError.Malformation = .syntax
  let reason: String
  /// Counted from 0.
  let line: Int?
}

/// How many bytes aliases and tag prefixes may add to the text of a file. Without a limit, a small file
/// that repeats one long text could fill the memory of a phone.
let maximumExpansion = 1 << 20

/// Returns YAML input as UTF-8 without a byte order mark, and refuses the characters yaml.v3 refuses.
///
/// yaml.v3 reads its input in pieces, so it can miss a bad character after the point where it stopped.
/// This checks the whole input.
func decodeYAMLText(_ raw: [UInt8]) throws(YAMLError) -> [UInt8] {
  if raw.starts(with: [0xFF, 0xFE]) { return try decodeUTF16(raw, littleEndian: true) }
  if raw.starts(with: [0xFE, 0xFF]) { return try decodeUTF16(raw, littleEndian: false) }
  let text = raw.starts(with: [0xEF, 0xBB, 0xBF]) ? Array(raw.dropFirst(3)) : raw
  var decoder = Unicode.UTF8.ForwardParser()
  var bytes = text.makeIterator()
  var line = 0
  while true {
    switch decoder.parseScalar(from: &bytes) {
    case .valid(let encoded):
      let scalar = Unicode.UTF8.decode(encoded)
      guard isAllowed(scalar) else { throw YAMLError(reason: "control characters are not allowed", line: line) }
      if scalar == "\n" { line += 1 }
    case .error: throw YAMLError(reason: "invalid UTF-8", line: line)
    case .emptyInput: return text
    }
  }
}

private func isAllowed(_ scalar: Unicode.Scalar) -> Bool {
  switch scalar.value {
  case 0x09, 0x0A, 0x0D, 0x20...0x7E, 0x85, 0xA0...0xD7FF, 0xE000...0xFFFD, 0x10000...0x10FFFF: true
  default: false
  }
}

private func decodeUTF16(_ raw: [UInt8], littleEndian: Bool) throws(YAMLError) -> [UInt8] {
  guard raw.count % 2 == 0 else { throw YAMLError(reason: "incomplete UTF-16 character", line: nil) }
  let units = stride(from: 2, to: raw.count, by: 2).map { index in
    let (first, second) = (UInt16(raw[index]), UInt16(raw[index + 1]))
    return littleEndian ? second << 8 | first : first << 8 | second
  }
  var decoder = Unicode.UTF16.ForwardParser()
  var iterator = units.makeIterator()
  var out: [UInt8] = []
  while true {
    switch decoder.parseScalar(from: &iterator) {
    case .valid(let encoded):
      let scalar = Unicode.UTF16.decode(encoded)
      guard isAllowed(scalar) else { throw YAMLError(reason: "control characters are not allowed", line: nil) }
      out += Array(String(scalar).utf8)
    case .error: throw YAMLError(reason: "invalid UTF-16", line: nil)
    case .emptyInput: return out
    }
  }
}
