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

  /// Runs the replacer on every value that is not a map. The reserved keys are removed before it, so it cannot
  /// save one under another name, and after it, so it cannot make one.
  func prepare(_ attributes: [String: AttributeValue], isEvent: Bool) -> [String: AttributeValue] {
    let reserved = Self.reservedKeys + (isEvent ? [Spec.eventNameKey, ""] : [""])
    var prepared = attributes
    for key in reserved { prepared[key] = nil }
    guard let replace else { return prepared }
    var replaced: [String: AttributeValue] = [:]
    for key in prepared.keysInByteOrder() {
      // Each attribute has its own bound, so a very large one takes no other with it.
      var room = 2048
      let one = Self.replaceMembers([key: prepared[key] ?? ""], path: [], replace, &room)
      replaced.merge(one) { _, new in new }
    }
    for key in reserved { replaced[key] = nil }
    return replaced
  }

  private static func replaceMembers(
    _ members: [String: AttributeValue], path: [String],
    _ replace: (Telemetry.LogAttribute) -> Telemetry.LogAttribute?, _ room: inout Int
  ) -> [String: AttributeValue] {
    var replaced: [String: AttributeValue] = [:]
    // In key order, so the same record always gives the same result when two keys become one.
    for key in members.keysInByteOrder(first: max(room, 0)) {
      // Dropping what is left keeps a value from passing without the replacer.
      room -= 1
      guard room >= 0, let value = members[key] else { return replaced }
      if case .map(let inner) = value {
        guard path.count < 16, !key.isEmpty else { continue }
        // A map that loses all it had goes too, as in the policy.
        let kept = replaceMembers(inner, path: path + [key], replace, &room)
        if !kept.isEmpty || inner.isEmpty { replaced[key] = .map(kept) }
      } else if let result = replace(.init(key: key, value: value, path: path)), !result.key.isEmpty {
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
    guard let permission = currentPermission else { return }
    log(level, name, attributes, eventName: name, permission)
  }

  /// Runs `body` with a new record that ``record`` returns until `body` ends.
  public func withRecord<Result>(_ body: (Record) throws -> Result) rethrows -> Result {
    let (record, storage) = beginRecord()
    return try carrier.withStorage(storage) { try body(record) }
  }

  /// Runs `body` with a new record that ``record`` returns until `body` ends, also in the tasks it starts.
  public nonisolated(nonsending) func withRecord<Result>(
    _ body: nonisolated(nonsending) (Record) async throws -> Result
  ) async rethrows -> Result {
    let (record, storage) = beginRecord()
    return try await carrier.withStorage(storage) { try await body(record) }
  }

  /// The record of the work that is running now, or nil outside ``withRecord(_:)-(_(Record)->Result)``.
  public var record: Record? { currentContext?.record }

  private func beginRecord() -> (Record, ContextStorage) {
    var record = Record(self, nil)
    let storage = storage { context in
      record = Record(self, context.token)
      context.record = record
    }
    return (record, storage)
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

  /// What a log record is written with: the context and the token of the moment when it was logged.
  struct LogPermission {
    let context: Context?
    let token: RecordingToken
  }

  /// nil while nothing may be recorded.
  var currentPermission: LogPermission? {
    let context = currentContext
    return (context?.token ?? gate.token).map { LogPermission(context: context, token: $0) }
  }

  func log(
    _ level: Logger.Level, _ message: String, _ attributes: [String: AttributeValue], eventName: String? = nil,
    logger: String? = nil, source: LogRecord.Source? = nil, _ permission: LogPermission
  ) {
    do {
      try write(level, message, attributes, eventName: eventName, logger: logger, source: source, permission)
    } catch {
      report(error)
    }
  }

  /// Writes a record to every sink, and throws the first error after that. `exportsRejected` says whether a
  /// record that a sink refused is still exported.
  func write(
    _ level: Logger.Level, _ message: String, _ attributes: [String: AttributeValue], eventName: String?,
    logger: String? = nil, source: LogRecord.Source? = nil, _ permission: LogPermission?,
    exportsRejected: Bool = true
  ) throws {
    guard let permission, !permission.token.isRetired else { return }
    let token = permission.token
    var record = LogRecord(
      nanoseconds: Clock.now(), level: level, message: message, eventName: eventName,
      spanContext: permission.context?.spanContext,
      attributes: logs.prepare(attributes, isEvent: eventName != nil), logger: logger, source: source)
    let found = policy.applyToLog(&record.attributes)
    record.droppedAttributeCount = found.oversized
    violations.add(found, on: .logs, token)

    var failure: (any Error)?
    for sink in logs.sinks where !token.isRetired {
      do { try sink.write(record) } catch { failure = failure ?? error }
    }
    if let failure, !exportsRejected { throw failure }
    logs.limits.apply(to: &record)
    for processor in logs.processors { processor.add(record, token) }
    if let failure { throw failure }
  }
}
