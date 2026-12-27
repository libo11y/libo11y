import Libo11yPolicy
import Libo11ySpec

extension Telemetry.LogRecord {
  /// The record as one line of JSON, as every libo11y implementation writes it to the console: the time, the
  /// level and the message, then the span and the event, then the attributes in key order.
  var jsonLine: [UInt8] {
    var json = JSONWriter()
    json.out.append(UInt8(ascii: "{"))
    json.write("time", .string(Self.timestamp(nanoseconds)))
    json.write("level", .string(level.severityText))
    json.write("msg", .string(message))
    if let spanContext {
      json.write("trace_id", .string(spanContext.traceID.description))
      json.write("span_id", .string(spanContext.spanID.description))
    }
    if let eventName { json.write(Spec.eventNameKey, .string(eventName)) }
    for key in attributes.keysInByteOrder() {
      if let value = attributes[key] { json.write(key, value) }
    }
    json.out += Array("}\n".utf8)
    return json.out
  }

  /// RFC 3339 in UTC with the digits of the second that are needed.
  static func timestamp(_ nanoseconds: UInt64) -> String {
    let (days, second) = (nanoseconds / 1_000_000_000).quotientAndRemainder(dividingBy: 86_400)
    // The Gregorian date of a day, from Howard Hinnant's algorithm. A `DateFormatter` for each record would
    // cost far more than the rest of the line.
    let shifted = days + 719_468
    let era = shifted / 146_097
    let dayOfEra = shifted % 146_097
    let yearOfEra = (dayOfEra - dayOfEra / 1_460 + dayOfEra / 36_524 - dayOfEra / 146_096) / 365
    let dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100)
    let marchMonth = (5 * dayOfYear + 2) / 153
    let day = dayOfYear - (153 * marchMonth + 2) / 5 + 1
    let month = marchMonth < 10 ? marchMonth + 3 : marchMonth - 9
    let year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0)

    func padded(_ value: UInt64, _ width: Int) -> String {
      let digits = String(value)
      return String(repeating: "0", count: max(width - digits.utf8.count, 0)) + digits
    }
    var fraction = padded(nanoseconds % 1_000_000_000, 9)
    while fraction.hasSuffix("0") { fraction.removeLast() }
    return "\(padded(year, 4))-\(padded(month, 2))-\(padded(day, 2))T\(padded(second / 3_600, 2)):"
      + "\(padded(second / 60 % 60, 2)):\(padded(second % 60, 2))\(fraction.isEmpty ? "" : "." + fraction)Z"
  }
}

/// Writes JSON as Go's `log/slog` does.
private struct JSONWriter {
  var out: [UInt8] = []

  mutating func write(_ key: String, _ value: AttributeValue) {
    if out.last != UInt8(ascii: "{") { out.append(UInt8(ascii: ",")) }
    write(key)
    out.append(UInt8(ascii: ":"))
    write(value)
  }

  mutating func write(_ value: AttributeValue) {
    switch value {
    case .string(let text): write(text)
    case .bool(let flag): out += Array((flag ? "true" : "false").utf8)
    case .int(let number): out += Array(String(number).utf8)
    // JSON has no text for the others.
    case .double(let number):
      if number.isFinite { out += Array(goJSONFloat(number).utf8) } else { write(goFloat(number)) }
    case .bytes(let bytes): out += [UInt8(ascii: "\"")] + base64(bytes) + [UInt8(ascii: "\"")]
    case .array(let elements):
      out.append(UInt8(ascii: "["))
      for (index, element) in elements.enumerated() {
        if index > 0 { out.append(UInt8(ascii: ",")) }
        write(element)
      }
      out.append(UInt8(ascii: "]"))
    case .map(let members):
      out.append(UInt8(ascii: "{"))
      for key in members.keysInByteOrder() {
        if let member = members[key] { write(key, member) }
      }
      out.append(UInt8(ascii: "}"))
    }
  }

  private mutating func write(_ text: String) {
    out.append(UInt8(ascii: "\""))
    for scalar in text.unicodeScalars {
      switch scalar {
      case "\"", "\\": out += [UInt8(ascii: "\\"), UInt8(ascii: scalar)]
      case "\n": out += Array("\\n".utf8)
      case "\r": out += Array("\\r".utf8)
      case "\t": out += Array("\\t".utf8)
      case "\u{2028}": out += Array("\\u2028".utf8)
      case "\u{2029}": out += Array("\\u2029".utf8)
      case "\0"..<" ":
        let hex = String(scalar.value, radix: 16)
        out += Array(("\\u00" + (hex.utf8.count < 2 ? "0" : "") + hex).utf8)
      default: out += Array(Unicode.UTF8.encode(scalar) ?? Unicode.UTF8.encodedReplacementCharacter)
      }
    }
    out.append(UInt8(ascii: "\""))
  }
}
