import Libo11yPolicy

/// A span that has ended, after the sensitivity policy.
public struct SpanData: Sendable {
  public struct Event: Sendable {
    public let name: String
    public let time: UInt64
    public internal(set) var attributes: [String: AttributeValue]
    public internal(set) var droppedAttributeCount: Int
  }

  public struct Link: Sendable {
    public let context: Telemetry.SpanContext
    public internal(set) var attributes: [String: AttributeValue]
    public internal(set) var droppedAttributeCount: Int
  }

  public let context: Telemetry.SpanContext
  public let parent: Telemetry.SpanContext?
  public let kind: Telemetry.Span.Kind
  /// Nanoseconds since 1970, as every time here.
  public let startTime: UInt64
  public internal(set) var endTime: UInt64 = 0
  public internal(set) var name: String
  public internal(set) var attributes: [String: AttributeValue] = [:]
  public internal(set) var droppedAttributeCount = 0
  public internal(set) var events: [Event] = []
  public internal(set) var droppedEventCount = 0
  public internal(set) var links: [Link] = []
  public internal(set) var droppedLinkCount = 0
  public internal(set) var status = Telemetry.Span.Status.unset
}

/// How much one span may hold. The defaults and the variables are OpenTelemetry's.
struct SpanLimits: Sendable, Equatable {
  var attributeValueLength = Int.max
  var attributeCount = 128
  var eventCount = 128
  var linkCount = 128
  var attributesPerEvent = 128
  var attributesPerLink = 128

  init(_ variables: [String: String] = [:]) {
    variables.readLimit(
      "OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT", "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT", into: &attributeValueLength)
    variables.readLimit("OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT", "OTEL_ATTRIBUTE_COUNT_LIMIT", into: &attributeCount)
    variables.readLimit("OTEL_SPAN_EVENT_COUNT_LIMIT", into: &eventCount)
    variables.readLimit("OTEL_SPAN_LINK_COUNT_LIMIT", into: &linkCount)
    variables.readLimit("OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT", into: &attributesPerEvent)
    variables.readLimit("OTEL_LINK_ATTRIBUTE_COUNT_LIMIT", into: &attributesPerLink)
  }
}

extension Dictionary where Key == String, Value == String {
  /// Reads a limit from the first of these variables that has a number. A negative one means no limit.
  func readLimit(_ names: String..., into limit: inout Int) {
    guard let value = names.lazy.compactMap({ self[$0].flatMap { Int(trimmed($0)) } }).first else { return }
    limit = value < 0 ? .max : value
  }
}

extension AttributeValue {
  /// The value with each text in it cut to `length` characters of Unicode, and bytes to `length` bytes. A
  /// token that does not fit is left out, because a part of one says nothing.
  fileprivate func cut(to length: Int) -> AttributeValue? {
    switch self {
    case .string(let text):
      guard text.unicodeScalars.count > length else { return self }
      return PIIHashKey.isToken(text) ? nil : .string(String(text.unicodeScalars.prefix(length)))
    case .bytes(let bytes): return .bytes(Array(bytes.prefix(length)))
    case .array(let elements):
      let kept = elements.compactMap { $0.cut(to: length) }
      return kept.isEmpty && !elements.isEmpty ? nil : .array(kept)
    case .map(let members):
      let kept = members.compactMapValues { $0.cut(to: length) }
      return kept.isEmpty && !members.isEmpty ? nil : .map(kept)
    default: return self
    }
  }
}

extension Dictionary where Key == String, Value == AttributeValue {
  /// Adds attributes up to a limit and returns how many did not fit. A key that is already there changes.
  mutating func add(_ attributes: [String: AttributeValue], limit: Int) -> Int {
    var dropped = 0
    // In key order, so the same attributes always give the same span.
    for key in attributes.count + count > limit ? attributes.keys.sorted() : Array(attributes.keys) {
      guard let value = attributes[key], !key.isEmpty, count < limit || self[key] != nil else {
        dropped += 1
        continue
      }
      self[key] = value
    }
    return dropped
  }

  /// Cuts every value to `length` and returns how many attributes had to go. Call it after the policy, which
  /// also bounds how deep a value nests.
  mutating func cut(to length: Int) -> Int {
    guard length < .max else { return 0 }
    let before = count
    self = compactMapValues { $0.cut(to: length) }
    return before - count
  }
}

extension Array {
  /// Adds an element, and drops the oldest when there are more than `limit`. Returns how many were dropped.
  mutating func appendEvicting(_ element: Element, limit: Int) -> Int {
    guard limit > 0 else { return 1 }
    append(element)
    guard count > limit else { return 0 }
    removeFirst()
    return 1
  }
}
