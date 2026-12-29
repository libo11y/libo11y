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
  /// save one under another name, and after it, so it cannot make one. Returns also how many attributes were
  /// left out whole because they are too large for it.
  func prepare(
    _ attributes: [String: AttributeValue], isEvent: Bool
  ) -> (attributes: [String: AttributeValue], oversized: Int) {
    let reserved = Self.reservedKeys + (isEvent ? [Spec.eventNameKey, ""] : [""])
    var prepared = attributes
    for key in reserved { prepared[key] = nil }
    guard let replace else { return (prepared, 0) }
    var replaced: [String: AttributeValue] = [:]
    var oversized = 0
    for key in prepared.keysInByteOrder() {
      // Each attribute has its own bound, so a very large one takes no other with it.
      var walk = ReplacerWalk(replace: replace)
      let one = walk.members([key: prepared[key] ?? ""], path: [])
      if one.isEmpty, walk.isCut { oversized += 1 }
      replaced.merge(one) { _, new in new }
    }
    for key in reserved { replaced[key] = nil }
    return (replaced, oversized)
  }
}

/// Runs the replacer on one attribute.
private struct ReplacerWalk {
  let replace: (Telemetry.LogAttribute) -> Telemetry.LogAttribute?
  var room = 2048
  /// Whether a part was left out because of its depth or of the room.
  var isCut = false

  mutating func members(_ members: [String: AttributeValue], path: [String]) -> [String: AttributeValue] {
    var replaced: [String: AttributeValue] = [:]
    // In key order, so the same record always gives the same result when two keys become one.
    for key in members.keysInByteOrder(first: max(room, 0) + 1) {
      // Dropping what is left keeps a value from passing without the replacer.
      room -= 1
      guard room >= 0, let value = members[key] else {
        isCut = true
        return replaced
      }
      if case .map(let inner) = value {
        guard !key.isEmpty else { continue }
        guard path.count < 16 else {
          isCut = true
          continue
        }
        // A map that loses all it had goes too, as in the policy.
        let kept = self.members(inner, path: path + [key])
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
    return (context?.token ?? newToken(carrier.storage)).map { LogPermission(context: context, token: $0) }
  }

  func log(
    _ level: Logger.Level, _ message: String, _ attributes: [String: AttributeValue], eventName: String? = nil,
    logger: String? = nil, source: LogRecord.Source? = nil, _ permission: LogPermission, isExported: Bool = true
  ) {
    do {
      try write(
        level, message, attributes, eventName: eventName, logger: logger, source: source, permission,
        isExported: isExported)
    } catch {
      report(error)
    }
  }

  /// Writes a record to every sink, and throws the first error after that. `exportsRejected` says whether a
  /// record that a sink refused is still exported, and `isExported` whether any is.
  func write(
    _ level: Logger.Level, _ message: String, _ attributes: [String: AttributeValue], eventName: String?,
    logger: String? = nil, source: LogRecord.Source? = nil, _ permission: LogPermission?,
    exportsRejected: Bool = true, isExported: Bool = true
  ) throws {
    guard let permission else { return }
    let spanContext = permission.context?.spanContext
    let token = spanContext?.provenance.joined(to: permission.token) ?? permission.token
    guard !token.isRetired else { return }
    let prepared = logs.prepare(attributes, isEvent: eventName != nil)
    var record = LogRecord(
      nanoseconds: Clock.now(), level: level, message: message, eventName: eventName,
      spanContext: spanContext, attributes: prepared.attributes, logger: logger,
      source: source, token: token)
    let found = policy.applyToLog(&record.attributes)
    record.droppedAttributeCount = prepared.oversized + found.oversized
    violations.add(found, on: .logs, token)

    var failure: (any Error)?
    for sink in logs.sinks where !token.isRetired {
      do { try sink.write(record) } catch { failure = failure ?? error }
    }
    if let failure, !exportsRejected { throw failure }
    if isExported, !logs.processors.isEmpty {
      record.addSource()
      logs.limits.apply(to: &record)
      for processor in logs.processors { processor.add(record, token) }
    }
    if let failure { throw failure }
  }
}
