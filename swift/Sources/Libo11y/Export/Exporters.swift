import CLibo11yCurl

/// Builds the exporters of a handle.
enum Exporters {
  /// Adds a processor for each of `signals`, which sends to the collector that `variables` name.
  static func add(
    _ signals: [Signal], to parts: inout Telemetry.Parts, _ variables: [String: String], report: (String) -> Void
  ) throws(Libo11yError) {
    // Signals share the general variables, and each problem in one is reported once.
    var problems: [String] = []
    var configurations: [(signal: Signal, configuration: ExporterConfiguration)] = []
    for signal in signals {
      let configuration = try ExporterConfiguration(signal, variables) {
        if !problems.contains($0) { problems.append($0) }
      }
      configurations.append((signal, configuration))
    }
    for problem in problems { report(problem) }

    let transports = try transports(for: configurations.map(\.configuration))
    parts.transports = transports
    let resource = parts.resource
    let reporter = ExportErrorReporter(parts.report)
    parts.exportErrors = reporter
    for (index, (signal, configuration)) in configurations.enumerated() {
      let transport = transports[index % transports.count]
      switch signal {
      case .traces:
        let exporter = OTLPExporter<SpanData>(configuration, transport, report: reporter.report) {
          OTLPRequest.traces($0, resource)
        }
        parts.spanProcessors.append(BatchProcessor(exporter, .init(variables), report: reporter.report))
      case .logs:
        let exporter = OTLPExporter<Telemetry.LogRecord>(configuration, transport, report: reporter.report) {
          OTLPRequest.logs($0, resource)
        }
        parts.logs.processors.append(
          BatchProcessor(exporter, .init(variables, prefix: "BLRP"), report: reporter.report))
      case .metrics:
        let exporter = OTLPExporter<MetricData>(configuration, transport, report: reporter.report) {
          OTLPRequest.metrics($0, resource)
        }
        parts.metricReaders.append(
          PeriodicMetricReader(
            exporter, temporality(variables, report: report), PeriodicMetricReader.interval(variables),
            report: reporter.report))
      }
    }
  }

  /// What the collector wants to get as changes.
  private static func temporality(_ variables: [String: String], report: (String) -> Void) -> TemporalityPreference {
    let prefix = "OTEL_EXPORTER_OTLP_METRICS_"
    let aggregation = trimmed(variables[prefix + "DEFAULT_HISTOGRAM_AGGREGATION"] ?? "").lowercased()
    if !["", "explicit_bucket_histogram"].contains(aggregation) {
      report("\(prefix)DEFAULT_HISTOGRAM_AGGREGATION is not explicit_bucket_histogram, which is all that libo11y has")
    }
    let name = trimmed(variables[prefix + "TEMPORALITY_PREFERENCE"] ?? "").lowercased()
    if name.isEmpty { return .cumulative }
    if let preference = TemporalityPreference(rawValue: name) { return preference }
    report("\(prefix)TEMPORALITY_PREFERENCE is not cumulative, delta or lowmemory. Metrics are cumulative")
    return .cumulative
  }

  /// One transport for all of `configurations`, or one for each.
  private static func transports(
    for configurations: [ExporterConfiguration]
  ) throws(Libo11yError) -> [any HTTPTransport] {
    if configurations.isEmpty { return [] }
    #if canImport(Darwin)
      // A session keeps its connections, so one that trusts other certificates needs its own.
      return configurations.map { URLSessionTransport(anchors: $0.anchors) }
    #else
      switch TransportProblem.start() {
      case nil: break
      case .startedTooLate: throw .startedTooLate
      case .curlFailed: throw .exportUnavailable(reason: "libcurl does not start")
      case .blockingResolver: throw .exportUnavailable(reason: "libcurl looks names up without a time limit")
      case .noTLS: throw .exportUnavailable(reason: "libcurl has no TLS")
      }
      var transports: [any HTTPTransport] = []
      // Where a name lookup can hold a thread up, it holds up only one signal.
      for _ in 0..<(libo11y_curl_quits_quickly() ? 1 : configurations.count) {
        guard let transport = CurlTransport() else { throw .exportUnavailable(reason: "there is no thread for it") }
        transports.append(transport)
      }
      return transports
    #endif
  }
}
