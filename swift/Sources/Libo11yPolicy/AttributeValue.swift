/// The value of an attribute, as OpenTelemetry defines it.
///
/// Two values are equal when a receiver would get the same bytes for them. That is stricter than Swift's
/// own comparison for text, where an accented letter equals the same letter with a separate accent, and
/// for `0.0` and `-0.0`. A `.double(.nan)` equals itself.
///
/// Do not build a value from input that chooses how deep it nests. As with any nested Swift value, freeing
/// one that is thousands of levels deep overflows the stack. libo11y sends 16 levels at most.
@nonexhaustive
public enum AttributeValue: Sendable {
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

extension AttributeValue: Hashable {
  public static func == (left: AttributeValue, right: AttributeValue) -> Bool {
    switch (left, right) {
    case (.string(let left), .string(let right)): left.hasSameBytes(as: right)
    case (.bool(let left), .bool(let right)): left == right
    case (.int(let left), .int(let right)): left == right
    case (.double(let left), .double(let right)): left.bitPattern == right.bitPattern
    case (.bytes(let left), .bytes(let right)): left == right
    case (.array(let left), .array(let right)): left == right
    case (.map(let left), .map(let right)):
      left.count == right.count
        && left.allSatisfy { key, value in
          guard let index = right.index(forKey: key) else { return false }
          return right[index].key.hasSameBytes(as: key) && right[index].value == value
        }
    default: false
    }
  }

  public func hash(into hasher: inout Hasher) {
    switch self {
    case .string(let text): hasher.combine(text)
    case .bool(let flag): hasher.combine(flag)
    case .int(let number): hasher.combine(number)
    case .double(let number): hasher.combine(number.bitPattern)
    case .bytes(let bytes): hasher.combine(bytes)
    case .array(let elements): hasher.combine(elements)
    case .map(let members): hasher.combine(members)
    }
  }
}

extension String {
  /// Whether the UTF-8 text is the same. `==` compares characters, which can be spelled in several ways.
  package func hasSameBytes(as other: String) -> Bool { utf8.elementsEqual(other.utf8) }
}

extension Dictionary where Key == String {
  /// The first `limit` keys in the byte order of their UTF-8 text, which every libo11y implementation
  /// uses. Swift's own string order can differ.
  package func keysInByteOrder(first limit: Int = .max) -> [String] {
    func sorted(_ keys: some Sequence<String>) -> [String] {
      keys.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
    }
    guard count > limit else { return sorted(keys) }
    // Sorting in pieces keeps the work in a very large map close to one look at each key.
    var smallest: [String] = []
    for key in keys {
      smallest.append(key)
      if smallest.count >= 2 * limit { smallest = Array(sorted(smallest).prefix(limit)) }
    }
    return Array(sorted(smallest).prefix(limit))
  }
}

// Literals, so attributes read as `["http.route": "/users/{id}", "retries": 2]`.

extension AttributeValue: ExpressibleByStringInterpolation {
  public init(stringLiteral value: String) { self = .string(value) }
}

extension AttributeValue: ExpressibleByBooleanLiteral {
  public init(booleanLiteral value: Bool) { self = .bool(value) }
}

extension AttributeValue: ExpressibleByIntegerLiteral {
  public init(integerLiteral value: Int) { self = .int(value) }
}

extension AttributeValue: ExpressibleByFloatLiteral {
  public init(floatLiteral value: Double) { self = .double(value) }
}

extension AttributeValue: ExpressibleByArrayLiteral {
  public init(arrayLiteral elements: AttributeValue...) { self = .array(elements) }
}

extension AttributeValue: ExpressibleByDictionaryLiteral {
  /// The last value of a repeated key counts.
  public init(dictionaryLiteral elements: (String, AttributeValue)...) {
    self = .map(Dictionary(elements) { _, last in last })
  }
}
