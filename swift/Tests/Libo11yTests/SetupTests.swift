import Foundation
import Logging
import Testing

@testable import Libo11y
@testable import Libo11yPolicy

private final class Sink: Telemetry.LogSink {
  let records = Lock<[Telemetry.LogRecord]>([])
  let onWrite: @Sendable () throws -> Void

  init(_ onWrite: @escaping @Sendable () throws -> Void = {}) { self.onWrite = onWrite }

  func write(_ record: Telemetry.LogRecord) throws {
    records.withLock { $0.append(record) }
    try onWrite()
  }
}

private struct Broken: Error, CustomStringConvertible { let description = "broken" }

/// Options that read these variables and write nowhere but to `sinks`, unless the variables name an exporter.
private func options(_ variables: [String: String] = [:], sinks: [Sink] = []) -> Libo11y.Options {
  var options = Libo11y.Options(serviceName: "shop", serviceVersion: "1", deploymentEnvironment: .test)
  let none = Signal.allCases.map { ("OTEL_\($0.rawValue.uppercased())_EXPORTER", "none") }
  options.environment = .values(.init(uniqueKeysWithValues: none).merging(variables) { $1 })
  options.writesLogsToConsole = false
  options.logSinks = sinks
  return options
}

/// These tests share the default of the process, so they run one after another.
@Suite(.serialized) struct SetupTests {
  @Test func setsTheProcessUpOnce() throws {
    #expect(Libo11y.current === Telemetry.inert)
    // Each of these fails, and leaves the process as it was.
    #expect(throws: Libo11yError.noServiceName) { try Libo11y.setup(.init()) }
    let nested = Sink { #expect(throws: Libo11yError.alreadySetup) { try Libo11y.setup(options()) } }
    let failing = Sink { throw Broken() }
    #expect(throws: Libo11yError.startupSummaryRejected(reason: "broken")) {
      try Libo11y.setup(options(sinks: [nested, failing]))
    }
    #expect(nested.records.withLock { $0.count } == 1 && Libo11y.current === Telemetry.inert)
    var rejected = options(sinks: [failing])
    let exported = MemoryProcessor<Telemetry.LogRecord>()
    rejected.logProcessors = [exported]
    #expect(throws: Libo11yError.startupSummaryRejected(reason: "broken")) { try Libo11y.setup(rejected) }
    #expect(exported.items.isEmpty, "a pipeline that failed exports nothing")

    let sink = Sink()
    let telemetry = try Libo11y.setup(options(["OTEL_PROPAGATORS": "baggage"], sinks: [sink]))
    #expect(Libo11y.current === telemetry)
    #expect(throws: Libo11yError.alreadySetup) { try Libo11y.setup(options()) }
    let summary = try #require(sink.records.withLock { $0.first })
    #expect(summary.eventName == "o11y.telemetry.configured")
    #expect(summary.attributes["service.name"] == "shop" && summary.attributes["service.version"] == "1")
    #expect(summary.attributes["o11y.config.propagators"] == "baggage")

    // After a shutdown another handle can take its place. Until then its loggers go on.
    #expect(telemetry.shutdownAndWait().isComplete && Libo11y.current === telemetry)
    #expect(throws: Libo11yError.noServiceName) { try Libo11y.setup(.init()) }
    #expect(Libo11y.current === telemetry)
    let next = try Libo11y.setup(options())
    #expect(Libo11y.current === next && telemetry.shutdownAndWait().isComplete)
    #expect(throws: Libo11yError.alreadySetup) { try Libo11y.setup(options()) }
    // Whoever has waited for a shutdown can go on, also when it ran out of time.
    #expect(next.shutdownAndWait().isComplete)
    for _ in 0..<20 {
      let last = try Libo11y.setup(options())
      last.shutdownAndWait(timeout: .zero)
    }
  }
}

@Suite struct MakeTests {
  @Test func reportsWhatItWorksWith() throws {
    // An empty variable counts as unset.
    let unset = ["OTEL_TRACES_EXPORTER": "", "OTEL_METRICS_EXPORTER": "", "OTEL_LOGS_EXPORTER": ""]
    var configuration = try Libo11y.make(options(unset)).effectiveConfiguration
    #expect(
      configuration == [
        "o11y.config.traces": "otlp", "o11y.config.metrics": "otlp", "o11y.config.logs": "otlp",
        "o11y.config.console": "off", "o11y.config.level": "INFO", "o11y.config.sampler": "parentbased_always_on",
        "o11y.config.propagators": "traceparent,tracestate,baggage",
      ])
    var changed = options([
      "OTEL_TRACES_SAMPLER": "ALWAYS_OFF", "OTEL_PROPAGATORS": "none,baggage", "OTEL_LOGS_EXPORTER": "none",
      "OTEL_EXPORTER_OTLP_ENDPOINT": "https://user:secret@collector.example/x?key=1",
    ])
    changed.serviceVersion = nil
    changed.spanProcessors = [MemoryProcessor()]
    configuration = try Libo11y.make(changed).effectiveConfiguration
    #expect(configuration["o11y.config.sampler"] == "always_off" && configuration["o11y.config.logs"] == "none")
    #expect(configuration["o11y.config.propagators"] == "none" && configuration["o11y.config.traces"] == "injected")
    #expect(configuration["o11y.config.endpoint"] == "https://collector.example/x")
    #expect(configuration["o11y.config.service_version_fallback"] == "true")
  }

  @Test func anOptionWinsOverAVariable() throws {
    var options = options(["OTEL_TRACES_SAMPLER": "always_on", "OTEL_PROPAGATORS": "not known"])
    options.sampler = .alwaysOff
    options.propagators = [Telemetry.TraceContextPropagator()]
    options.allowsBaggage = { _ in false }
    let telemetry = try Libo11y.make(options)
    #expect(telemetry.effectiveConfiguration["o11y.config.sampler"] == "AlwaysOffSampler")
    #expect(telemetry.propagators.fields == ["traceparent", "tracestate"])
    #expect(!telemetry.startSpan("a").isRecording)
  }

  @Test(arguments: [
    (["OTEL_PROPAGATORS": "tracecontext,b3"], Libo11yError.unknownPropagator("b3")),
    (["OTEL_PROPAGATORS": "none,B3"], .unknownPropagator("B3")),
    (["OTEL_TRACES_EXPORTER": "zipkin"], .unknownExporter(variable: "OTEL_TRACES_EXPORTER", name: "zipkin")),
    (
      ["OTEL_METRICS_EXPORTER": "otlp", "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL": "grpc"],
      .unsupportedProtocol(variable: "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", name: "grpc")
    ),
    (
      ["OTEL_LOGS_EXPORTER": "otlp", "OTEL_EXPORTER_OTLP_PROTOCOL": "grpc"],
      .unsupportedProtocol(variable: "OTEL_EXPORTER_OTLP_PROTOCOL", name: "grpc")
    ),
  ])
  func refusesWhatItCannotDo(_ variables: [String: String], _ error: Libo11yError) {
    #expect(throws: error) { try Libo11y.make(options(variables)) }
  }

  /// A name that nothing would use cannot stop the kill switch, or a processor from the options.
  @Test func anExporterThatIsNotUsedIsNotChecked() throws {
    _ = try Libo11y.make(options(["OTEL_SDK_DISABLED": "true", "OTEL_TRACES_EXPORTER": "zipkin"]))
    var injected = options(["OTEL_TRACES_EXPORTER": "zipkin"])
    injected.spanProcessors = [MemoryProcessor()]
    #expect(try Libo11y.make(injected).effectiveConfiguration["o11y.config.traces"] == "injected")
    injected.propagators = []
    #expect(try Libo11y.make(injected).effectiveConfiguration["o11y.config.propagators"] == "none")
  }

  @Test func refusesABadPolicy() throws {
    var options = options()
    options.piiMode = .hash(key: .init([1, 2, 3]))
    #expect(throws: Libo11yError.hashKeyTooShort) { try Libo11y.make(options) }
    options.piiMode = .drop
    let registry = try Libo11y.AppRegistry(
      namespace: "shop", attributes: [.init("shop.a", type: .int, sensitivity: .secret, cardinality: .bounded)])
    options.appRegistries = [registry, registry]
    #expect(throws: Libo11yError.duplicateNamespace("shop")) { try Libo11y.make(options) }
  }

  @Test func theDisabledVariableTurnsExportOffAndKeepsLogs() throws {
    for (value, isDisabled, problems) in [("TRUE", true, 0), ("false", false, 0), ("1", false, 1)] {
      let (sink, exported, count) = (Sink(), MemoryProcessor<Telemetry.LogRecord>(), Lock(0))
      var options = options(["OTEL_SDK_DISABLED": value], sinks: [sink])
      options.logProcessors = [exported]
      options.errorHandler = { _ in count.withLock { $0 += 1 } }
      let telemetry = try Libo11y.make(options)
      telemetry.event("e")
      #expect(telemetry.isDisabled == isDisabled && count.withLock { $0 } == problems, "\(value)")
      #expect(sink.records.withLock { $0.count } == 1 && exported.items.isEmpty == isDisabled)
      #expect(telemetry.effectiveConfiguration["o11y.config.logs"] == (isDisabled ? "none" : "injected"))
    }
  }

  @Test func countsAnIdentityThatIsNotRequired() throws {
    var options = options()
    options.serviceName = nil
    options.requiresIdentity = false
    options.resourceAttributes = ["host.ip": "10.0.0.1"]
    let totals = try Libo11y.make(options).violations.totals
    #expect(
      totals == [
        .init(signal: .resource, rule: "identity_service_name"): 1, .init(signal: .resource, rule: "pii_attribute"): 1,
      ])
  }

  @Test func theInertHandleRecordsNothing() {
    #expect(!Telemetry.inert.startSpan("a").isRecording && Telemetry.inert.effectiveConfiguration.isEmpty)
  }

  /// A hermetic handle reads no variable, so the variables of the machine that runs the tests do not count.
  @Test func aHermeticHandleReadsNothing() throws {
    var options = options()
    options.environment = .hermetic
    #expect(try Libo11y.make(options).effectiveConfiguration["o11y.config.traces"] == "none")
    #expect(Libo11y.Environment.hermetic.variables.isEmpty)
    #expect(Libo11y.Environment.values(["A": "", "B": "1"]).variables == ["B": "1"])
  }
}

/// An application can have a type of this name, and names libo11y's through `Libo11y`.
private enum Shadow {
  struct Telemetry {}
  static func make(_ options: Libo11y.Options) throws(Libo11yError) -> Libo11y.Telemetry {
    try Libo11y.make(options)
  }
}
