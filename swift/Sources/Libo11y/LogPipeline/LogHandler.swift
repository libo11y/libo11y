import Libo11yPolicy
import Logging

extension Telemetry {
  /// Writes the records of a swift-log `Logger` to every sink of a handle, each with the active span.
  public struct LogHandler: Logging.LogHandler {
    let telemetry: Telemetry
    let label: String
    public var metadata: Logger.Metadata = [:]
    public var metadataProvider: Logger.MetadataProvider?
    private var level: Logger.Level

    init(_ telemetry: Telemetry, label: String) {
      self.telemetry = telemetry
      self.label = label
      level = telemetry.logs.level
    }

    /// The lowest level that is written. Inside ``Telemetry/withForcedLogs(_:)-(()->Result)`` every level is.
    public var logLevel: Logger.Level {
      get { telemetry.currentContext?.forcesLogs == true ? .trace : level }
      set { level = newValue }
    }

    public subscript(metadataKey key: String) -> Logger.Metadata.Value? {
      get { metadata[key] }
      set { metadata[key] = newValue }
    }

    public func log(event: LogEvent) {
      // Metadata can run code of the application, so the permission comes first.
      guard let permission = telemetry.currentPermission else { return }
      var attributes: [String: AttributeValue] = [:]
      // A later source wins.
      for metadata in [metadata, metadataProvider?.get(), event.metadata] {
        for (key, value) in metadata ?? [:] { attributes[key] = AttributeValue(metadata: value) }
      }
      if let error = event.error {
        let type = AttributeValue.string(typeName(of: error))
        let found: [String: AttributeValue] = [
          "error.type": type, "exception.type": type, "exception.message": .string(String(describing: error)),
        ]
        attributes.merge(found) { given, _ in given }
      }
      telemetry.log(
        event.level, event.message.description, attributes, logger: label,
        source: .init(file: event.file, function: event.function, line: event.line), permission)
    }
  }

  /// The handler that libo11y gives to swift-log. The application installs it, because swift-log can be set
  /// up only once in a process:
  ///
  /// ```swift
  /// LoggingSystem.bootstrap(telemetry.logHandler(label:))
  /// ```
  public func logHandler(label: String) -> LogHandler { LogHandler(self, label: label) }

  /// A logger that writes to this handle, whatever the application gave to `LoggingSystem`.
  public func logger(label: String) -> Logger { Logger(label: label) { logHandler(label: $0) } }
}

extension AttributeValue {
  /// The value of swift-log's metadata. A number or a `Bool` in `.stringConvertible` keeps its type.
  ///
  /// The work is bounded. What is past either bound here is also past the bounds of the policy, which drops
  /// it.
  init(metadata: Logger.MetadataValue) {
    var room = 1 << 16
    self = Self.convert(metadata, depth: 0, &room)
  }

  private static func convert(_ value: Logger.MetadataValue, depth: Int, _ room: inout Int) -> AttributeValue {
    room -= 1
    switch value {
    case .string(let text): return .string(text)
    case .stringConvertible(let value):
      switch value {
      case let flag as Bool: return .bool(flag)
      case let number as any BinaryInteger: return Int(exactly: number).map(AttributeValue.int) ?? .string("\(number)")
      case let number as Double: return .double(number)
      case let number as Float: return .double(Double(number))
      default: return .string(value.description)
      }
    case .array(let elements):
      var converted: [AttributeValue] = []
      if depth < 16 {
        for element in elements where room > 0 { converted.append(convert(element, depth: depth + 1, &room)) }
      }
      // An empty map at this depth is what the policy drops, and an empty array it would keep.
      return depth < 16 ? .array(converted) : .map([:])
    case .dictionary(let members):
      var converted: [String: AttributeValue] = [:]
      if depth < 16 {
        for key in members.keysInByteOrder(first: Swift.max(room, 1)) where room > 0 {
          if let member = members[key] { converted[key] = convert(member, depth: depth + 1, &room) }
        }
      }
      return .map(converted)
    }
  }
}
