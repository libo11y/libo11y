import Dispatch
import Libo11yPolicy

/// A telemetry pipeline: traces, logs and metrics that share one identity.
///
/// ``Libo11y/setup(_:)`` returns the one for the process.
public final class Telemetry: Sendable {
  /// What a handle is made of.
  struct Parts {
    var resource = Resource.empty
    var configuration: [String: String] = [:]
    var gate = RecordingGate.alwaysOpen()
    var carrier: any ContextCarrier = TaskLocalCarrier()
    var policy: SensitivityPolicy
    var propagators = Propagators([TraceContextPropagator(), BaggagePropagator()]) { _ in true }
    /// Whether `OTEL_SDK_DISABLED` turned off spans, metrics and export.
    var isDisabled = false
    var sampler = Sampler.parentBased(root: .alwaysOn)
    var spanLimits = SpanLimits()
    var spanProcessors: [any TelemetryProcessor<SpanData>] = []
    var logs = LogPipeline()
    var metrics = MetricPipeline.Settings()
    var metricReaders: [any MetricReader] = []
    var measuresProcess = false
    /// What the exporters of the processors send with.
    var transports: [any HTTPTransport] = []
    var exportErrors: ExportErrorReporter?
    var report: @Sendable (any Error) -> Void = { _ in }
  }

  let id = HandleID()
  let resource: Resource
  /// The configuration that this handle works with, as `o11y.config.*` attributes. The startup summary has
  /// the same.
  public let effectiveConfiguration: [String: String]
  package let gate: RecordingGate
  let carrier: any ContextCarrier
  let policy: SensitivityPolicy
  let propagators: Propagators
  let isDisabled: Bool
  let sampler: SamplingRule
  let spanLimits: SpanLimits
  let spanProcessors: [any TelemetryProcessor<SpanData>]
  let logs: LogPipeline
  let metrics: MetricPipeline
  let metricReaders: [any MetricReader]
  let transports: [any HTTPTransport]
  let exportErrors: ExportErrorReporter?
  let lifecycle = Lock(Lifecycle.running)
  /// What the exports of the shutdown have reported until now.
  let shutdownProgress = Lock<Gathering?>(nil)
  /// Runs one call at a time to a processor that can block, in the order of `processors`.
  let processorQueues: [DispatchQueue]
  /// Reports a problem of libo11y itself. It never logs through this handle.
  let report: @Sendable (any Error) -> Void
  let violations = ViolationCounter()

  init(_ parts: Parts) {
    resource = parts.resource
    effectiveConfiguration = parts.configuration
    gate = parts.gate
    carrier = parts.carrier
    policy = parts.policy
    propagators = parts.propagators
    isDisabled = parts.isDisabled
    sampler = SamplingRule(parts.sampler)
    spanLimits = parts.spanLimits
    spanProcessors = parts.isDisabled ? [] : parts.spanProcessors
    var logs = parts.logs
    if parts.isDisabled { logs.processors = [] }
    self.logs = logs
    transports = parts.transports
    exportErrors = parts.exportErrors
    report = parts.report
    metricReaders = parts.isDisabled ? [] : parts.metricReaders
    var settings = parts.metrics
    settings.temporalities = metricReaders.map(\.temporality)
    let bind: ObservableCallback.Binder = { [id, carrier] token, body in
      var context = Context(token: token)
      context.isBound = true
      carrier.withStorage(ContextStorage().with(context, for: id), body)
    }
    metrics = MetricPipeline(settings, policy, gate, bind: bind, report: exportErrors?.report ?? report)
    processorQueues = (0..<(spanProcessors.count + logs.processors.count + metricReaders.count)).map { _ in
      DispatchQueue(label: "ing.o11y.libo11y.processor", qos: .userInitiated)
    }
    if metricReaders.isEmpty { return }
    observeViolations()
    #if os(macOS) || os(Linux)
      if parts.measuresProcess { observeProcess() }
    #endif
    metrics.finishOwnCallbacks()
    for (number, reader) in metricReaders.enumerated() { reader.attach(to: metrics, number: number) }
  }

  /// Everything that takes telemetry out of the handle.
  var processors: [(signal: Signal, processor: any FlushableProcessor)] {
    spanProcessors.map { (.traces, $0) } + metricReaders.map { (.metrics, $0) } + logs.processors.map { (.logs, $0) }
  }

  /// Without a shutdown, everything that is not sent yet is lost.
  deinit {
    for (_, processor) in processors { processor.abandon() }
    metrics.stop()
  }

  /// Stops recording, and forgets everything that is not sent yet.
  package func stopRecording() {
    gate.close()
    metrics.discard()
    for (_, processor) in processors { processor.discard() }
  }
}

extension Telemetry {
  package var resourceAttributes: [String: AttributeValue] { resource.attributes }
  package var violationCounts: [(signal: Spec.Signal, rule: String, count: Int)] {
    violations.totals.map { ($0.key.signal, $0.key.rule, $0.value) }
  }

  package var isRunning: Bool { lifecycle.withLock { if case .running = $0 { true } else { false } } }
}
