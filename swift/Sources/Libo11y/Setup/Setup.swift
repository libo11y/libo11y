import Libo11yPolicy
import Libo11ySpec
import Logging

/// A setting that libo11y could not use. Setup goes on with the default.
struct ConfigurationProblem: Error, CustomStringConvertible {
  let description: String
}

extension Libo11y {
  private enum Default {
    case unset
    /// A call to `setup` is on its way.
    case claimed
    case set(Telemetry)
    /// The handle was shut down. Its loggers still work, so it stays until there is another one.
    case released(Telemetry)
  }

  private static let processDefault = Lock(Default.unset)

  /// The handle that ``setup(_:)`` made, or one that records nothing before that.
  public static var current: Telemetry {
    processDefault.withLock { state in
      switch state {
      case .set(let telemetry), .released(let telemetry): telemetry
      case .unset, .claimed: .inert
      }
    }
  }

  /// Lets another handle become the default of the process, when it is this one.
  static func release(_ telemetry: Telemetry) {
    processDefault.withLock { state in
      if case .set(let current) = state, current === telemetry { state = .released(telemetry) }
    }
  }

  /// Starts the libcurl of the system, which exports telemetry on Linux.
  ///
  /// Call it first in `main`, before the first `await`, on a system whose libcurl is older than 7.86, such as Ubuntu 22.04 and Red Hat
  /// Enterprise Linux 9. That one can start only while the process has one thread, and ``setup(_:)`` throws
  /// ``Libo11yError/startedTooLate`` when it comes after that. Elsewhere this call is not needed and does no harm.
  public static func prepare() { _ = TransportProblem.start() }

  /// Builds a telemetry pipeline and makes it the default of the process. Call it once, early in the program.
  /// It can be called again after ``Telemetry/shutdown(timeout:)``.
  ///
  /// ```swift
  /// let telemetry = try Libo11y.setup(.init(serviceName: "shop", deploymentEnvironment: .production))
  /// LoggingSystem.bootstrap(telemetry.logHandler(label:))
  /// ```
  ///
  /// It never waits for a collector. An application that must run without telemetry can go on with
  /// ``Telemetry/inert`` when this throws.
  public static func setup(_ options: Options) throws(Libo11yError) -> Telemetry {
    let before: Default? = processDefault.withLock { state in
      switch state {
      case .unset, .released:
        defer { state = .claimed }
        return state
      case .claimed, .set: return nil
      }
    }
    guard let before else { throw .alreadySetup }
    // The log sinks of the application run from here on, so the lock is not held.
    do {
      let telemetry = try make(options)
      if options.writesStartupSummary { try telemetry.writeStartupSummary() }
      processDefault.withLock { $0 = .set(telemetry) }
      return telemetry
    } catch {
      processDefault.withLock { $0 = before }
      throw error
    }
  }

  /// Builds a telemetry pipeline that is not the default of the process, for a test or for a second pipeline.
  ///
  /// Keep the handle for as long as you need it, and end it with ``Telemetry/shutdown(timeout:)``. Swift can release
  /// it right after its last use, and what it has not sent by then is lost.
  public static func make(_ options: Options) throws(Libo11yError) -> Telemetry {
    try make(options, gate: .alwaysOpen())
  }

  /// Builds a pipeline whose recording `gate` decides about, and which keeps its context in `carrier`.
  package static func make(
    _ options: Options, gate: RecordingGate, carrier: (any ContextCarrier)? = nil
  ) throws(Libo11yError) -> Telemetry {
    let report = options.errorHandler ?? { [handler = DefaultErrorHandler()] in handler.report(String(describing: $0)) }
    let problem: (String) -> Void = { report(ConfigurationProblem(description: $0)) }
    let variables = options.environment.variables

    let policy: SensitivityPolicy
    do {
      policy = try SensitivityPolicy(mode: options.piiMode, registries: options.appRegistries)
    } catch {
      switch error {
      case .hashKeyTooShort: throw .hashKeyTooShort
      case .duplicateNamespace(let namespace): throw .duplicateNamespace(namespace)
      }
    }
    var parts = Telemetry.Parts(policy: policy)
    parts.resource = try Resource(options, variables: variables, policy: policy, report: problem)
    parts.gate = gate
    if let carrier { parts.carrier = carrier }
    parts.report = report

    let disabled = variables["OTEL_SDK_DISABLED"]?.lowercased()
    parts.isDisabled = disabled == "true"
    if let disabled, disabled != "true", disabled != "false" {
      problem("OTEL_SDK_DISABLED is neither true nor false. Telemetry stays on")
    }

    let propagators: [any Telemetry.Propagator]
    if let chosen = options.propagators {
      propagators = chosen
    } else {
      propagators = try propagatorNames(variables["OTEL_PROPAGATORS"]).compactMap(propagator(named:))
    }
    parts.propagators = Propagators(propagators, allowsBaggage: options.allowsBaggage)

    parts.sampler =
      options.sampler
      ?? .init(
        name: variables["OTEL_TRACES_SAMPLER"], argument: variables["OTEL_TRACES_SAMPLER_ARG"], report: problem)
    parts.spanLimits = SpanLimits(variables)
    parts.spanProcessors = options.spanProcessors

    parts.logs.level = options.logLevel
    parts.logs.replace = options.replaceLogAttribute
    parts.logs.sinks = (options.writesLogsToConsole ? [ConsoleSink(report: report)] : []) + options.logSinks
    parts.logs.limits = LogLimits(variables)
    parts.logs.processors = options.logProcessors

    parts.metrics.views = options.metricViews
    parts.metrics.filter = options.exemplarFilter ?? exemplarFilter(variables, report: problem)
    parts.metricReaders = options.metricReaders
    parts.measuresProcess = options.collectsProcessMetrics

    var configuration = [
      "console": options.writesLogsToConsole ? "json" : "off", "level": options.logLevel.severityText,
      "sampler": samplerName(options, variables), "propagators": propagatorSummary(parts.propagators),
    ]
    for signal in ["traces", "metrics", "logs"] {
      configuration[signal] = try exporterName(signal, options, variables, isDisabled: parts.isDisabled)
    }
    if parts.resource.usesVersionFallback { configuration["service_version_fallback"] = "true" }
    for name in ["endpoint", "traces_endpoint", "metrics_endpoint", "logs_endpoint"] {
      if let endpoint = variables["OTEL_EXPORTER_OTLP_" + name.uppercased()] {
        configuration[name] = sanitizedEndpoint(endpoint)
      }
    }
    parts.configuration = .init(uniqueKeysWithValues: configuration.map { ("\(Spec.Attr.config).\($0)", $1) })

    if !parts.isDisabled {
      let signals = Signal.allCases.filter { configuration[$0.rawValue] == "otlp" }
      try Exporters.add(signals, to: &parts, variables, report: problem)
    }

    let telemetry = Telemetry(parts)
    for (rule, count) in parts.resource.violations.byRule { telemetry.violations.add(resourceRule: rule, count) }
    for rule in parts.resource.identityViolations { telemetry.violations.add(resourceRule: rule) }
    return telemetry
  }

  private static func exemplarFilter(
    _ variables: [String: String], report: (String) -> Void
  ) -> Telemetry.ExemplarFilter {
    let name = trimmed(variables["OTEL_METRICS_EXEMPLAR_FILTER"] ?? "").lowercased()
    if name.isEmpty { return .traceBased }
    if let filter = Telemetry.ExemplarFilter(rawValue: name) { return filter }
    report("OTEL_METRICS_EXEMPLAR_FILTER is not trace_based, always_on or always_off. Exemplars are trace_based")
    return .traceBased
  }

  /// The names in `OTEL_PROPAGATORS`, or the default ones.
  private static func propagatorNames(_ list: String?) throws(Libo11yError) -> [String] {
    let names = (list ?? "").split(separator: ",").map { trimmed(String($0)) }.filter { !$0.isEmpty }
    for name in names where propagator(named: name) == nil && name != "none" { throw .unknownPropagator(name) }
    if names.contains("none") { return [] }
    return names.isEmpty ? ["tracecontext", "baggage"] : names
  }

  private static func propagator(named name: String) -> (any Telemetry.Propagator)? {
    switch name {
    case "tracecontext": Telemetry.TraceContextPropagator()
    case "baggage": Telemetry.BaggagePropagator()
    default: nil
    }
  }

  private static func propagatorSummary(_ propagators: Propagators) -> String {
    if !propagators.fields.isEmpty { return propagators.fields.joined(separator: ",") }
    return propagators.propagators.isEmpty ? "none" : "custom"
  }

  /// The name of the sampler as `OTEL_TRACES_SAMPLER` spells it, or the description of the option.
  private static func samplerName(_ options: Options, _ variables: [String: String]) -> String {
    if let sampler = options.sampler { return sampler.description }
    let known = [
      "always_on", "always_off", "traceidratio", "parentbased_always_on", "parentbased_always_off",
      "parentbased_traceidratio",
    ]
    let name = trimmed(variables["OTEL_TRACES_SAMPLER"] ?? "").lowercased()
    return known.contains(name) ? name : "parentbased_always_on"
  }

  private static func exporterName(
    _ signal: String, _ options: Options, _ variables: [String: String], isDisabled: Bool
  ) throws(Libo11yError) -> String {
    if isDisabled { return "none" }
    let isInjected =
      signal == "traces" && !options.spanProcessors.isEmpty || signal == "logs" && !options.logProcessors.isEmpty
      || signal == "metrics" && !options.metricReaders.isEmpty
    if isInjected { return "injected" }
    if case .hermetic = options.environment { return "none" }
    let variable = "OTEL_\(signal.uppercased())_EXPORTER"
    let name = trimmed(variables[variable] ?? "")
    guard ["", "otlp", "none"].contains(name) else { throw .unknownExporter(variable: variable, name: name) }
    return name.isEmpty ? "otlp" : name
  }
}

extension Telemetry {
  /// A handle for an application that goes on without telemetry. It records nothing and passes an inbound
  /// trace on. Its loggers write to the console, except on iOS.
  public static let inert = {
    var logs = LogPipeline()
    if Libo11y.Options().writesLogsToConsole { logs.sinks = [ConsoleSink { _ in }] }
    var parts = Parts(policy: .standard)
    parts.logs = logs
    parts.isDisabled = true
    return Telemetry(parts)
  }()

  /// Writes the configuration through the whole log pipeline, so a sink that does not work fails setup and
  /// not a record that somebody needs later.
  fileprivate func writeStartupSummary() throws(Libo11yError) {
    var attributes = effectiveConfiguration.mapValues { AttributeValue.string($0) }
    for key in ["service.name", "service.version"] { attributes[key] = resource.attributes[key] }
    do {
      let name = Spec.Event.telemetryConfigured
      try write(.info, name, attributes, eventName: name, currentPermission, exportsRejected: false)
    } catch {
      throw .startupSummaryRejected(reason: String(describing: error))
    }
  }
}
