import Foundation

/// One block of a file in PEM form (RFC 7468).
struct PEMBlock {
  /// Such as `CERTIFICATE`.
  let label: String
  /// What is inside, in DER form unless it is encrypted.
  let content: Data
  /// Whether it needs a password.
  let isEncrypted: Bool

  /// The blocks of the file, in order. Text around them is a comment. Returns nil when the file cannot be read or
  /// a block is broken.
  static func read(_ path: String) -> [PEMBlock]? {
    // `FileManager.contents(atPath:)` of Swift 6.2 loses memory for an empty file.
    guard let data = try? FileHandle(forReadingAtPath: path)?.readToEnd() else { return nil }
    var blocks: [PEMBlock] = []
    var open: (label: String, lines: [String])?
    for line in String(decoding: data, as: UTF8.self).split(
      omittingEmptySubsequences: false, whereSeparator: \.isNewline)
    {
      let text = trimmed(String(line))
      if let block = open {
        if text == "-----END \(block.label)-----" {
          guard let done = PEMBlock(block.label, block.lines) else { return nil }
          blocks.append(done)
          open = nil
        } else {
          open?.lines.append(text)
        }
      } else if text.hasPrefix("-----BEGIN "), text.hasSuffix("-----"), text.count > 16 {
        open = (String(text.dropFirst(11).dropLast(5)), [])
      }
    }
    return open == nil ? blocks : nil
  }

  private init?(_ label: String, _ lines: [String]) {
    self.label = label
    // An older form of a key can begin with headers, such as `Proc-Type: 4,ENCRYPTED`, and an empty line.
    let count = lines.first?.contains(":") == true ? lines.firstIndex(of: "") ?? lines.count : 0
    isEncrypted = label.hasPrefix("ENCRYPTED ") || lines[..<count].contains { $0.contains("ENCRYPTED") }
    guard let content = Data(base64Encoded: lines[count...].joined()) else { return nil }
    self.content = content
  }

  /// Whether `reader` takes the content.
  func isReadable(_ reader: (UnsafePointer<UInt8>?, Int) -> Bool) -> Bool {
    Array(content).withUnsafeBufferPointer { reader($0.baseAddress, $0.count) }
  }

  /// Whether the content starts with a whole sequence of DER, as every certificate and key does. OpenSSL adds more
  /// to a `TRUSTED CERTIFICATE`, and writes other blocks before a key.
  var isSequence: Bool {
    let bytes = [UInt8](content)
    guard bytes.count > 2, bytes[0] == 0x30 else { return false }
    let first = Int(bytes[1])
    if first < 0x80 { return bytes.count >= 2 + first }
    let count = first & 0x7F
    guard (1...4).contains(count), bytes.count > 2 + count else { return false }
    return bytes.count >= 2 + count + bytes[2..<(2 + count)].reduce(0) { $0 << 8 | Int($1) }
  }
}
