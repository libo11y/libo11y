/// The value of an attribute, as OpenTelemetry defines it.
public enum AttributeValue: Sendable, Hashable {
  case string(String)
  case bool(Bool)
  case int(Int)
  case double(Double)
  case bytes([UInt8])
  case array([AttributeValue])
  case map([String: AttributeValue])

  /// Whether the value can hold other values.
  var isComposite: Bool {
    switch self {
    case .array, .map: true
    default: false
    }
  }
}

extension Dictionary where Key == String {
  /// The keys in the byte order of their UTF-8 text, which every libo11y implementation uses. Swift's
  /// own string order can differ.
  func keysInByteOrder() -> [String] {
    keys.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
  }
}
