import Libo11yPolicy

extension Telemetry {
  /// Decides which traces are recorded.
  @nonexhaustive
  public indirect enum Sampler: Sendable, CustomStringConvertible {
    case alwaysOn
    case alwaysOff
    /// This share of all traces, from 0 to 1. Every service with the same ratio picks the same traces.
    case ratio(Double)
    /// Follows the decision of the service that started the trace. `root` decides about a trace that starts
    /// here.
    case parentBased(root: Sampler)

    func samples(_ traceID: TraceID, parent: SpanContext?) -> Bool {
      switch self {
      case .alwaysOn: return true
      case .alwaysOff: return false
      case .ratio(let ratio):
        if ratio >= 1 { return true }
        // This also refuses a ratio that is not a number.
        guard ratio > 0 else { return false }
        return traceID.low >> 1 < UInt64(ratio * 0x1p63)
      case .parentBased(let root): return parent?.isSampled ?? root.samples(traceID, parent: nil)
      }
    }

    /// The text of OpenTelemetry's Go SDK, which the startup summary of every implementation shows.
    public var description: String {
      switch self {
      case .alwaysOn: "AlwaysOnSampler"
      case .alwaysOff: "AlwaysOffSampler"
      case .ratio(let ratio) where ratio >= 1: "AlwaysOnSampler"
      case .ratio(let ratio): "TraceIDRatioBased{\(ratio > 0 ? goFloat(ratio) : "0")}"
      case .parentBased(let root):
        "ParentBased{root:\(root),remoteParentSampled:AlwaysOnSampler,"
          + "remoteParentNotSampled:AlwaysOffSampler,localParentSampled:AlwaysOnSampler,"
          + "localParentNotSampled:AlwaysOffSampler}"
      }
    }

    /// Reads `OTEL_TRACES_SAMPLER` and its argument. `report` gets what is wrong with them.
    init(name: String?, argument: String?, report: (String) -> Void) {
      func ratio() -> Sampler {
        guard let argument = argument.map(trimmed), !argument.isEmpty else { return .ratio(1) }
        guard let value = Double(argument), (0...1).contains(value) else {
          report("OTEL_TRACES_SAMPLER_ARG is not a number from 0 to 1. Every trace is sampled")
          return .ratio(1)
        }
        return .ratio(value)
      }
      switch name.map({ trimmed($0).lowercased() }) ?? "" {
      case "", "parentbased_always_on": self = .parentBased(root: .alwaysOn)
      case "always_on": self = .alwaysOn
      case "always_off": self = .alwaysOff
      case "traceidratio": self = ratio()
      case "parentbased_always_off": self = .parentBased(root: .alwaysOff)
      case "parentbased_traceidratio": self = .parentBased(root: ratio())
      case let unknown:
        report("OTEL_TRACES_SAMPLER names no sampler: \(goQuote(unknown.utf8)). parentbased_always_on is used")
        self = .parentBased(root: .alwaysOn)
      }
    }
  }
}
