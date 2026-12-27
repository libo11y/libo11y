import Libo11ySpec

// Text as Go's standard library writes it. libo11y's implementations share their messages and their
// PII tokens byte for byte, and Go defines both.

/// `value` as Go's `strconv.FormatFloat(value, 'g', -1, 64)` writes it: the shortest digits that read
/// back as the same number, with an exponent when it is below -4 or above 5.
package func goFloat(_ value: Double) -> String {
  if value.isNaN { return "NaN" }
  if value.isInfinite { return value < 0 ? "-Inf" : "+Inf" }
  let sign = value.sign == .minus ? "-" : ""
  if value == 0 { return sign + "0" }

  // Swift writes the same digits in another layout: "1234567.5", "1e-05" or "1.5e+21".
  let parts = value.magnitude.description.split(separator: "e")
  let mantissa = parts[0].split(separator: ".")
  let whole = mantissa[0]
  let fraction = mantissa.count > 1 ? mantissa[1] : ""
  let written = (whole + fraction).drop { $0 == "0" }
  var digits = String(written)
  while digits.last == "0" { digits.removeLast() }
  // The power of ten of the first digit.
  let shift = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
  let exponent = shift + whole.count - 1 - (whole.count + fraction.count - written.count)

  if exponent < -4 || exponent >= 6 {
    let rest = digits.dropFirst()
    let power = String(exponent.magnitude)
    return sign + digits.prefix(1) + (rest.isEmpty ? "" : "." + rest) + "e" + (exponent < 0 ? "-" : "+")
      + (power.count < 2 ? "0" : "") + power
  }
  if exponent < 0 { return sign + "0." + String(repeating: "0", count: -exponent - 1) + digits }
  let point = exponent + 1
  if digits.count <= point { return sign + digits + String(repeating: "0", count: point - digits.count) }
  return sign + digits.prefix(point) + "." + digits.dropFirst(point)
}

/// One character at the start of some bytes. A byte that starts no valid character is one on its own,
/// with no `scalar`.
struct GoRune {
  let scalar: UInt32?
  let width: Int

  init(_ bytes: ArraySlice<UInt8>) {
    let start = bytes.startIndex
    let first = bytes[start]
    let (count, second): (Int, ClosedRange<UInt8>)
    switch first {
    case 0..<0x80:
      (scalar, width) = (UInt32(first), 1)
      return
    case 0xC2...0xDF: (count, second) = (2, 0x80...0xBF)
    case 0xE0: (count, second) = (3, 0xA0...0xBF)
    case 0xED: (count, second) = (3, 0x80...0x9F)
    case 0xE1...0xEF: (count, second) = (3, 0x80...0xBF)
    case 0xF0: (count, second) = (4, 0x90...0xBF)
    case 0xF1...0xF3: (count, second) = (4, 0x80...0xBF)
    case 0xF4: (count, second) = (4, 0x80...0x8F)
    default: (count, second) = (0, 0...0)
    }
    guard count > 0, bytes.count >= count, second.contains(bytes[start + 1]),
      bytes[(start + 2)..<(start + count)].allSatisfy({ (0x80...0xBF).contains($0) })
    else {
      (scalar, width) = (nil, 1)
      return
    }
    scalar = bytes[(start + 1)..<(start + count)].reduce(UInt32(first) & (0x7F >> UInt32(count))) {
      $0 << 6 | UInt32($1) & 0x3F
    }
    width = count
  }
}

/// Whether Go's `unicode.IsPrint` accepts `scalar`.
func isGoPrint(_ scalar: UInt32) -> Bool {
  // The number of bounds at or below the character. It is odd inside a range, and at a range's last
  // character it is even.
  var (low, high) = (0, goPrintRanges.count)
  while low < high {
    let middle = (low + high) / 2
    if goPrintRanges[middle] <= scalar { low = middle + 1 } else { high = middle }
  }
  return low % 2 == 1 || low > 0 && goPrintRanges[low - 1] == scalar
}

/// `bytes` as Go's `%q` quotes a string.
package func goQuote(_ bytes: some Sequence<UInt8>) -> String {
  func hex(_ value: UInt32, _ digits: Int) -> String {
    let text = String(value, radix: 16)
    return String(repeating: "0", count: digits - text.count) + text
  }
  var rest = Array(bytes)[...]
  var out = "\""
  while let first = rest.first {
    let rune = GoRune(rest)
    defer { rest = rest.dropFirst(rune.width) }
    guard let scalar = rune.scalar else {
      out += "\\x" + hex(UInt32(first), 2)
      continue
    }
    switch scalar {
    case 0x22: out += "\\\""
    case 0x5C: out += "\\\\"
    case 0x07: out += "\\a"
    case 0x08: out += "\\b"
    case 0x0C: out += "\\f"
    case 0x0A: out += "\\n"
    case 0x0D: out += "\\r"
    case 0x09: out += "\\t"
    case 0x0B: out += "\\v"
    case _ where isGoPrint(scalar): out += String(decoding: rest.prefix(rune.width), as: UTF8.self)
    case 0..<0x20, 0x7F: out += "\\x" + hex(scalar, 2)
    case 0..<0x10000: out += "\\u" + hex(scalar, 4)
    default: out += "\\U" + hex(scalar, 8)
    }
  }
  return out + "\""
}

/// `bytes` without the white space at each end, as Go's `strings.TrimSpace` returns them.
func goTrimSpace(_ bytes: [UInt8]) -> ArraySlice<UInt8> {
  func isSpace(_ rune: GoRune) -> Bool {
    switch rune.scalar ?? 0 {
    case 0x09...0x0D, 0x20, 0x85, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000: true
    default: false
    }
  }
  var (start, end) = (0, 0)
  var index = 0
  while index < bytes.count {
    let rune = GoRune(bytes[index...])
    index += rune.width
    if !isSpace(rune) {
      end = index
    } else if end == 0 {
      start = index
    }
  }
  return end == 0 ? [] : bytes[start..<end]
}
