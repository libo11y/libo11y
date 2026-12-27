import Libo11yPolicy

/// A telemetry pipeline: traces, logs and metrics that share one identity.
///
/// ``Libo11y/setup(_:)`` returns the one for the process.
public final class Telemetry: Sendable {
  /// What a handle is made of.
  struct Parts {
    var gate = RecordingGate.alwaysOpen()
    var carrier: any ContextCarrier = TaskLocalCarrier()
    var policy: SensitivityPolicy
    var propagators = Propagators([TraceContextPropagator(), BaggagePropagator()]) { _ in true }
    /// Whether `OTEL_SDK_DISABLED` turned off spans, metrics and export.
    var isDisabled = false
    var sampler = Sampler.parentBased(root: .alwaysOn)
    var spanLimits = SpanLimits()
    var spanProcessors: [any TelemetryProcessor<SpanData>] = []
  }

  package let gate: RecordingGate
  let carrier: any ContextCarrier
  let policy: SensitivityPolicy
  let propagators: Propagators
  let isDisabled: Bool
  let sampler: Sampler
  let spanLimits: SpanLimits
  let spanProcessors: [any TelemetryProcessor<SpanData>]
  let violations = ViolationCounter()

  init(_ parts: Parts) {
    gate = parts.gate
    carrier = parts.carrier
    policy = parts.policy
    propagators = parts.propagators
    isDisabled = parts.isDisabled
    sampler = parts.sampler
    spanLimits = parts.spanLimits
    spanProcessors = parts.isDisabled ? [] : parts.spanProcessors
  }

  /// Stops recording, and forgets everything that is not sent yet.
  package func stopRecording() {
    gate.close()
    for processor in spanProcessors { processor.discard() }
  }
}
