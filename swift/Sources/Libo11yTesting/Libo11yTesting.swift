@_exported import Libo11y

/// An isolated handle with synchronous in-memory processors. Each test can own one.
/// Use `collect()` once and keep its result when checking several properties of a measurement.
public final class Recorder: Sendable {
  public let telemetry: Telemetry
  private let traces = MemoryProcessor<SpanData>()
  private let records = MemoryProcessor<Telemetry.LogRecord>()
  private let reader: MemoryMetricReader
  private let collecting = Lock(false)

  /// Ignores the process environment, turns off console and process metrics and installs no globals.
  /// Any extra sinks explicitly passed by the caller still receive log records.
  public init(_ options: Libo11y.Options = .init(), temporality: Temporality = .cumulative) throws(Libo11yError) {
    var options = options
    options.serviceName = options.serviceName ?? "test"
    options.deploymentEnvironment = options.deploymentEnvironment ?? Spec.Environment.test.rawValue
    options.environment = .hermetic
    options.writesLogsToConsole = false
    options.collectsProcessMetrics = false
    reader = MemoryMetricReader(temporality == .delta ? .delta : .cumulative, patience: .seconds(2))
    options.spanProcessors = [traces]
    options.logProcessors = [records]
    options.metricReaders = [reader]
    telemetry = try Libo11y.make(options)
  }

  public var resource: [String: AttributeValue] { telemetry.resourceAttributes }
  public var spans: [SpanData] { traces.items }
  public var logs: [Telemetry.LogRecord] { records.items }

  /// Reads the instruments and runs observable callbacks. A delta reader starts its next interval here.
  /// Only one collection can run at a time. An overlapping call, including one from
  /// inside an observable callback, returns an empty snapshot without consuming a delta.
  public func collect() -> [MetricData] {
    let started = collecting.withLock { active in
      guard !active else { return false }
      active = true
      return true
    }
    guard started else { return [] }
    defer { collecting.withLock { $0 = false } }
    return reader.collect()
  }

  /// Throwing lets the caller's test framework report failures at the call site.
  public struct Failure: Error, CustomStringConvertible, Sendable {
    public let description: String
    init(_ description: String) { self.description = description }
  }

  /// Checks resource identity, registered event fields and secret attributes, including redacted ones.
  public func assertConforms() throws(Failure) {
    for key in SpecTables.requiredTier0 where resource[key] == nil {
      throw Failure("Missing resource attribute \(key)")
    }
    for item in telemetry.violationCounts where item.rule != "pii_attribute" {
      throw Failure("\(item.count) violations of \(item.rule) on \(item.signal.rawValue)")
    }
    for log in logs {
      let name: String
      if let event = log.eventName {
        name = event
      } else if case .string(let event) = log.attributes[Spec.eventNameKey] {
        name = event
      } else {
        continue
      }
      guard let event = SpecTables.events.first(where: { $0.name == name }) else { continue }
      // The log policy has already bounded the depth and size of these groups.
      var keys = Set<String>()
      func visit(_ fields: [String: AttributeValue], prefix: String) {
        for (key, value) in fields {
          let path = prefix + key
          if case .map(let group) = value { visit(group, prefix: path + ".") } else { keys.insert(path) }
        }
      }
      visit(log.attributes, prefix: "")
      for key in event.required where !keys.contains(key) {
        throw Failure("Event \(name) is missing \(key)")
      }
      for key in event.requiredTemplates {
        let prefix = key + "."
        guard keys.contains(where: { $0.hasPrefix(prefix) && $0 != prefix }) else {
          throw Failure("Event \(name) needs an attribute under \(prefix)")
        }
      }
    }
  }

  /// Call after ending local spans. Remote parents and unsampled spans have no local snapshot.
  public func assertCorrelated() throws(Failure) {
    let ended = Set(spans.map(\.context))
    for record in logs {
      if let context = record.spanContext, !context.isRemote, context.isSampled, !ended.contains(context) {
        throw Failure("No recorded span for log with span ID \(context.spanID)")
      }
    }
  }

  /// Checks for a recorded span named by both a log and an exemplar of this metric.
  public func assertTriangle(in metrics: [MetricData], metric: String) throws(Failure) {
    let common = Set(spans.map(\.context)).intersection(logs.compactMap(\.spanContext))
    for item in metrics where item.name == metric {
      for exemplar in item.exemplars {
        if common.contains(where: { $0.traceID == exemplar.traceID && $0.spanID == exemplar.spanID }) { return }
      }
    }
    throw Failure("No span shared by a log and a \(metric) exemplar")
  }
}

extension MetricData {
  /// The exemplars across all series in this snapshot.
  public var exemplars: [Exemplar] {
    switch content {
    case .sum(_, _, let points), .gauge(let points): points.flatMap(\.exemplars)
    case .histogram(_, let points): points.flatMap(\.exemplars)
    @unknown default: []
    }
  }
}
