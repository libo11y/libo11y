import Foundation

#if canImport(CryptoKit)
  import CryptoKit
#endif

/// The `service.instance.id`. A Kubernetes pod gives the same ID in every libo11y implementation, and
/// without one each process has a random ID.
func instanceID(podUID: String, podName: String, namespace: String) -> String {
  if !podUID.isEmpty { return uuid5(podUID) }
  if !podName.isEmpty { return uuid5(namespace + "/" + podName) }
  return processInstanceID
}

private let processInstanceID = UUID().uuidString.lowercased()

/// The version 5 UUID of `name` in the namespace that OpenTelemetry gives to instance IDs.
private func uuid5(_ name: String) -> String {
  let namespace: [UInt8] = [
    0x4D, 0x63, 0x00, 0x9A, 0x8D, 0x0F, 0x11, 0xEE, 0xAA, 0xD7, 0x4C, 0x79, 0x6E, 0xD8, 0xE3, 0x20,
  ]
  var bytes = Array(sha1(namespace + name.utf8).prefix(16))
  bytes[6] = bytes[6] & 0x0F | 0x50
  bytes[8] = bytes[8] & 0x3F | 0x80
  let digits = bytes.map { ($0 < 16 ? "0" : "") + String($0, radix: 16) }
  return [digits[0..<4], digits[4..<6], digits[6..<8], digits[8..<10], digits[10..<16]]
    .map { $0.joined() }.joined(separator: "-")
}

/// The SHA-1 of `message`. It names things here and protects nothing.
func sha1(_ message: [UInt8]) -> [UInt8] {
  #if canImport(CryptoKit)
    return Array(Insecure.SHA1.hash(data: message))
  #else
    var state: [UInt32] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0]
    var padded = message
    padded.append(0x80)
    padded += [UInt8](repeating: 0, count: (120 - padded.count % 64) % 64)
    let bitCount = UInt64(message.count) &* 8
    padded += stride(from: 56, through: 0, by: -8).map { UInt8(truncatingIfNeeded: bitCount >> UInt64($0)) }

    func rotate(_ word: UInt32, _ count: UInt32) -> UInt32 { word << count | word >> (32 - count) }
    var words = [UInt32](repeating: 0, count: 80)
    for start in stride(from: 0, to: padded.count, by: 64) {
      for index in 0..<16 {
        words[index] = padded[(start + 4 * index)..<(start + 4 * index + 4)].reduce(0) { $0 << 8 | UInt32($1) }
      }
      for index in 16..<80 {
        words[index] = rotate(words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16], 1)
      }
      var (a, b, c, d, e) = (state[0], state[1], state[2], state[3], state[4])
      for index in 0..<80 {
        let (mix, constant): (UInt32, UInt32) =
          switch index {
          case 0..<20: (b & c | ~b & d, 0x5A82_7999)
          case 20..<40: (b ^ c ^ d, 0x6ED9_EBA1)
          case 40..<60: (b & c | b & d | c & d, 0x8F1B_BCDC)
          default: (b ^ c ^ d, 0xCA62_C1D6)
          }
        (a, b, c, d, e) = (rotate(a, 5) &+ mix &+ e &+ constant &+ words[index], a, rotate(b, 30), c, d)
      }
      for (index, word) in [a, b, c, d, e].enumerated() { state[index] &+= word }
    }
    return state.flatMap { word in [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: word >> UInt32($0)) } }
  #endif
}
