import Libo11yPolicy

/// A span that has ended, after the sensitivity policy.
package struct SpanData: Sendable {
  package struct Event: Sendable {
    package let name: String
    package let time: UInt64
    package var attributes: [String: AttributeValue]
    package let droppedAttributeCount: Int
  }

  package struct Link: Sendable {
    package let context: Telemetry.SpanContext
    package var attributes: [String: AttributeValue]
    package let droppedAttributeCount: Int
  }

  package let context: Telemetry.SpanContext
  package let parent: Telemetry.SpanContext?
  package let kind: Telemetry.Span.Kind
  /// Nanoseconds since 1970, as every time here.
  package let startTime: UInt64
  package internal(set) var endTime: UInt64 = 0
  package internal(set) var name: String
  package internal(set) var attributes: [String: AttributeValue] = [:]
  package internal(set) var droppedAttributeCount = 0
  package internal(set) var events: [Event] = []
  package internal(set) var droppedEventCount = 0
  package internal(set) var links: [Link] = []
  package internal(set) var droppedLinkCount = 0
  package internal(set) var status = Telemetry.Span.Status.unset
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
  /// Reads a limit from the first of these variables that is set. A negative number means no limit, and text
  /// that is not a number has no effect.
  func readLimit(_ names: String..., into limit: inout Int) {
    guard let text = names.lazy.compactMap({ self[$0] }).first, let value = Int(trimmed(text)) else { return }
    limit = value < 0 ? .max : value
  }
}

extension AttributeValue {
  /// The value with each text in it cut to `length` characters of Unicode, and bytes to `length` bytes.
  func truncated(to length: Int) -> AttributeValue {
    guard length < .max else { return self }
    switch self {
    case .string(let text):
      guard text.utf8.count > length else { return self }
      return .string(String(String.UnicodeScalarView(text.unicodeScalars.prefix(length))))
    case .bytes(let bytes): return .bytes(Array(bytes.prefix(length)))
    case .array(let elements): return .array(elements.map { $0.truncated(to: length) })
    case .map(let members): return .map(members.mapValues { $0.truncated(to: length) })
    default: return self
    }
  }
}

extension Dictionary where Key == String, Value == AttributeValue {
  /// Adds attributes up to a limit and returns how many did not fit. A key that is already there changes.
  mutating func add(_ attributes: [String: AttributeValue], limit: Int, valueLength: Int = .max) -> Int {
    var dropped = 0
    // In key order, so the same attributes always give the same span.
    for key in attributes.count + count > limit ? attributes.keys.sorted() : Array(attributes.keys) {
      guard let value = attributes[key], !key.isEmpty, count < limit || self[key] != nil else {
        dropped += 1
        continue
      }
      self[key] = value.truncated(to: valueLength)
    }
    return dropped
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
