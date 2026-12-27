import Libo11ySpec

// Text as Go's standard library writes it. libo11y's implementations share their messages and their
// PII tokens byte for byte, and Go defines both.

/// `value` as Go's `strconv.FormatFloat(value, 'g', -1, 64)` writes it: the shortest digits that read
/// back as the same number, with an exponent when it is below -4 or above 5.
package func goFloat(_ value: Double) -> String {
  if value.isNaN { return "NaN" }
  if value.isInfinite { return value < 0 ? "-Inf" : "+Inf" }
  let (digits, exponent) = shortestDigits(value)
  return layout(value, digits, exponent, scientific: exponent < -4 || exponent >= 6, exponentDigits: 2)
}

/// `value`, which is finite, as Go's `encoding/json` writes it: with an exponent below 1e-6 and from 1e21.
package func goJSONFloat(_ value: Double) -> String {
  let (digits, exponent) = shortestDigits(value)
  return layout(value, digits, exponent, scientific: exponent < -6 || exponent >= 21, exponentDigits: 1)
}

/// The shortest digits that read back as a finite number, and the power of ten of the first one.
private func shortestDigits(_ value: Double) -> (digits: String, exponent: Int) {
  if value == 0 { return ("0", 0) }
  // Swift writes them in another layout: "1234567.5", "1e-05" or "1.5e+21".
  let parts = value.magnitude.description.split(separator: "e")
  let mantissa = parts[0].split(separator: ".")
  let whole = mantissa[0]
  let fraction = mantissa.count > 1 ? mantissa[1] : ""
  let written = (whole + fraction).drop { $0 == "0" }
  var digits = String(written)
  while digits.last == "0" { digits.removeLast() }
  let shift = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
  return (digits, shift + whole.count - 1 - (whole.count + fraction.count - written.count))
}

private func layout(
  _ value: Double, _ digits: String, _ exponent: Int, scientific: Bool, exponentDigits: Int
) -> String {
  let sign = value.sign == .minus ? "-" : ""
  if scientific {
    let rest = digits.dropFirst()
    let power = String(exponent.magnitude)
    return sign + digits.prefix(1) + (rest.isEmpty ? "" : "." + rest) + "e" + (exponent < 0 ? "-" : "+")
      + String(repeating: "0", count: max(exponentDigits - power.count, 0)) + power
  }
  if exponent < 0 { return sign + "0." + String(repeating: "0", count: -exponent - 1) + digits }
  let point = exponent + 1
  if digits.count <= point { return sign + digits + String(repeating: "0", count: point - digits.count) }
  return sign + digits.prefix(point) + "." + digits.dropFirst(point)
}

/// Whether Go's `unicode.IsPrint` accepts `scalar`.
func isGoPrint(_ scalar: UInt32) -> Bool {
  if (0x20..<0x7F).contains(scalar) { return true }
  // The number of bounds at or below the character. It is odd inside a range, and at a range's last
  // character it is even.
  var (low, high) = (0, goPrintRanges.count)
  while low < high {
    let middle = (low + high) / 2
    if goPrintRanges[middle] <= scalar { low = middle + 1 } else { high = middle }
  }
  return low % 2 == 1 || low > 0 && goPrintRanges[low - 1] == scalar
}

/// `text`, which is valid UTF-8, as Go's `%q` quotes a string.
package func goQuote(_ text: some Collection<UInt8>) -> String {
  func hex(_ value: UInt32, _ digits: Int) -> String {
    let text = String(value, radix: 16)
    return String(repeating: "0", count: digits - text.count) + text
  }
  var out = String.UnicodeScalarView()
  out.append("\"")
  for scalar in String(decoding: text, as: UTF8.self).unicodeScalars {
    switch scalar.value {
    case 0x22, 0x5C: out += ["\\", scalar]
    case 0x07: out += "\\a".unicodeScalars
    case 0x08: out += "\\b".unicodeScalars
    case 0x0C: out += "\\f".unicodeScalars
    case 0x0A: out += "\\n".unicodeScalars
    case 0x0D: out += "\\r".unicodeScalars
    case 0x09: out += "\\t".unicodeScalars
    case 0x0B: out += "\\v".unicodeScalars
    case let value where isGoPrint(value): out.append(scalar)
    case let value where value < 0x20 || value == 0x7F: out += ("\\x" + hex(value, 2)).unicodeScalars
    case let value where value < 0x10000: out += ("\\u" + hex(value, 4)).unicodeScalars
    case let value: out += ("\\U" + hex(value, 8)).unicodeScalars
    }
  }
  out.append("\"")
  return String(out)
}

/// `text`, which is valid UTF-8, without the white space at each end, as Go's `strings.TrimSpace`
/// returns it.
package func goTrimSpace(_ text: [UInt8]) -> [UInt8] {
  let scalars = String(decoding: text, as: UTF8.self).unicodeScalars
  guard let start = scalars.firstIndex(where: { !$0.properties.isWhitespace }),
    let end = scalars.lastIndex(where: { !$0.properties.isWhitespace })
  else { return [] }
  return Array(String(scalars[start...end]).utf8)
}
