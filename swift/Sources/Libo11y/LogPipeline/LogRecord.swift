import Foundation
import Libo11yPolicy
import Logging

extension Telemetry {
  /// One log record, after the attribute replacer and the sensitivity policy.
  public struct LogRecord: Sendable {
    /// Nanoseconds since 1970.
    let nanoseconds: UInt64
    public let level: Logger.Level
    public let message: String
    /// The name of an event, which ``Telemetry/event(_:level:attributes:)`` writes.
    public let eventName: String?
    /// The span that was active.
    public let spanContext: SpanContext?
    public internal(set) var attributes: [String: AttributeValue]
    /// The label of the logger.
    public let logger: String?
    let source: Source?
    /// The permission to write it, for a sink that does so later.
    var token: RecordingToken?
    var droppedAttributeCount = 0

    public var time: Date { Date(timeIntervalSince1970: Double(nanoseconds) / 1e9) }

    struct Source: Sendable, Equatable {
      let file: String
      let function: String
      let line: UInt
    }
  }

  /// Receives every log record on the thread that logs it.
  ///
  /// It must not block, and must not log through this handle.
  public protocol LogSink: Sendable {
    /// An error fails ``Libo11y/setup(_:)`` when the startup summary causes it. Later it goes to the error
    /// handler.
    func write(_ record: LogRecord) throws
  }

  /// An attribute of a log record before the sensitivity policy, for ``Libo11y/Options/replaceLogAttribute``.
  public struct LogAttribute: Sendable {
    public var key: String
    public var value: AttributeValue
    /// The keys of the maps around it, outermost first.
    public let path: [String]

    public init(key: String, value: AttributeValue, path: [String] = []) {
      self.key = key
      self.value = value
      self.path = path
    }
  }
}

extension Telemetry.LogRecord {
  /// Adds where the record was logged, for the exporters. What the application wrote under these names stays.
  mutating func addSource() {
    guard let source else { return }
    var found: [String: AttributeValue] = [
      "code.file.path": .string(source.file), "code.function.name": .string(source.function),
    ]
    if let line = Int(exactly: source.line) { found["code.line.number"] = .int(line) }
    attributes.merge(found) { given, _ in given }
  }
}

extension Logger.Level {
  /// The severity of OpenTelemetry's log data model.
  var severityNumber: Int {
    switch self {
    case .trace: 1
    case .debug: 5
    case .info: 9
    case .notice: 10
    case .warning: 13
    case .error: 17
    case .critical: 21
    }
  }

  var severityText: String { self == .warning ? "WARN" : rawValue.uppercased() }
}

/// How much one log record may export. The variables are OpenTelemetry's.
struct LogLimits: Sendable, Equatable {
  var attributeCount = 128
  var attributeValueLength = Int.max

  init(_ variables: [String: String] = [:]) {
    variables.readLimit(
      "OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT", "OTEL_ATTRIBUTE_COUNT_LIMIT", into: &attributeCount)
    variables.readLimit(
      "OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT", "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT",
      into: &attributeValueLength)
  }

  func apply(to record: inout Telemetry.LogRecord) {
    if record.attributes.count > attributeCount {
      var kept: [String: AttributeValue] = [:]
      record.droppedAttributeCount += kept.add(record.attributes, limit: attributeCount)
      record.attributes = kept
    }
    record.droppedAttributeCount += record.attributes.cut(to: attributeValueLength)
  }
}
