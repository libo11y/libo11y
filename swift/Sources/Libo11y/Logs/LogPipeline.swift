import Libo11yPolicy
import Libo11ySpec
import Logging

/// The log side of a handle: what every record passes, and where it goes.
struct LogPipeline: Sendable {
  var level = Logger.Level.info
  var replace: (@Sendable (Telemetry.LogAttribute) -> Telemetry.LogAttribute?)?
  /// The console, and the sinks of the application.
  var sinks: [any Telemetry.LogSink] = []
  /// What exports records.
  var processors: [any TelemetryProcessor<Telemetry.LogRecord>] = []
  var limits = LogLimits()

  /// Attributes that only libo11y writes at the top of a record.
  static let reservedKeys = ["trace_id", "span_id"]

  /// Runs the replacer on every value that is not a map, and removes the reserved keys.
  func prepare(_ attributes: [String: AttributeValue], isEvent: Bool) -> [String: AttributeValue] {
    var prepared = attributes
    if let replace {
      var room = 2048
      prepared = Self.replaceMembers(attributes, path: [], replace, &room)
    }
    for key in Self.reservedKeys { prepared[key] = nil }
    if isEvent { prepared[Spec.eventNameKey] = nil }
    prepared[""] = nil
    return prepared
  }

  private static func replaceMembers(
    _ members: [String: AttributeValue], path: [String],
    _ replace: (Telemetry.LogAttribute) -> Telemetry.LogAttribute?, _ room: inout Int
  ) -> [String: AttributeValue] {
    var replaced: [String: AttributeValue] = [:]
    // In key order, so the same record always gives the same result when two keys become one.
    for key in members.keysInByteOrder() {
      // Dropping what is left keeps a value from passing without the replacer.
      room -= 1
      guard room >= 0, let value = members[key] else { return replaced }
      if case .map(let inner) = value {
        guard path.count < 16 else { continue }
        replaced[key] = .map(replaceMembers(inner, path: path + [key], replace, &room))
      } else if let result = replace(.init(key: key, value: value, path: path)) {
        replaced[result.key] = result.value
      }
    }
    return replaced
  }
}

extension Telemetry {
  /// Writes an event: a log record that is known by its name and that passes every level.
  ///
  /// The names in `Spec.Event` have attributes that the specification requires.
  public func event(_ name: String, level: Logger.Level = .info, attributes: [String: AttributeValue] = [:]) {
    log(level, name, attributes, eventName: name)
  }

  /// Runs `body` with a new record that ``record`` returns until `body` ends.
  public func withRecord<Result>(_ body: (Record) throws -> Result) rethrows -> Result {
    let record = Record()
    return try carrier.withStorage(storage { $0.record = record }) { try body(record) }
  }

  /// Runs `body` with a new record that ``record`` returns until `body` ends, also in the tasks it starts.
  public nonisolated(nonsending) func withRecord<Result>(
    _ body: nonisolated(nonsending) (Record) async throws -> Result
  ) async rethrows -> Result {
    let record = Record()
    return try await carrier.withStorage(storage { $0.record = record }) { try await body(record) }
  }

  /// The record of the work that is running now, or nil outside ``withRecord(_:)-(_(Record)->Result)``.
  public var record: Record? { currentContext?.record }

  /// Writes what a record collected as one event. `attributes` win over those of the record.
  public func emit(_ record: Record, as name: String, attributes: [String: AttributeValue] = [:]) {
    event(name, attributes: record.snapshot.merging(attributes) { _, added in added })
  }

  /// Runs `body` with loggers that write every level, for records that must never be left out, such as an
  /// audit trail. The attribute replacer and the sensitivity policy still apply.
  public func withForcedLogs<Result>(_ body: () throws -> Result) rethrows -> Result {
    try carrier.withStorage(storage { $0.forcesLogs = true }, body)
  }

  /// Runs `body` with loggers that write every level, for records that must never be left out, such as an
  /// audit trail. The attribute replacer and the sensitivity policy still apply.
  public nonisolated(nonsending) func withForcedLogs<Result>(
    _ body: nonisolated(nonsending) () async throws -> Result
  ) async rethrows -> Result {
    try await carrier.withStorage(storage { $0.forcesLogs = true }, body)
  }

  func log(
    _ level: Logger.Level, _ message: String, _ attributes: [String: AttributeValue], eventName: String? = nil,
    logger: String? = nil, source: LogRecord.Source? = nil
  ) {
    do {
      try write(level, message, attributes, eventName: eventName, logger: logger, source: source)
    } catch {
      report(error)
    }
  }

  /// Writes a record to every sink, and throws the first error after that.
  func write(
    _ level: Logger.Level, _ message: String, _ attributes: [String: AttributeValue], eventName: String?,
    logger: String? = nil, source: LogRecord.Source? = nil
  ) throws {
    let context = currentContext
    guard let token = context?.token ?? gate.token else { return }
    var record = LogRecord(
      nanoseconds: Clock.now(), level: level, message: message, eventName: eventName, spanContext: context?.spanContext,
      attributes: logs.prepare(attributes, isEvent: eventName != nil), logger: logger, source: source)
    violations.add(policy.applyToLog(&record.attributes), on: .logs)

    var failure: (any Error)?
    for sink in logs.sinks where !token.isRetired {
      do { try sink.write(record) } catch { failure = failure ?? error }
    }
    logs.limits.apply(to: &record)
    for processor in logs.processors { processor.add(record, token) }
    if let failure { throw failure }
  }
}
