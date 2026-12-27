import Libo11yPolicy

/// Why libo11y could not be set up.
@nonexhaustive
public enum Libo11yError: Error, Sendable, Equatable, CustomStringConvertible {
  /// ``Libo11y/setup(_:)`` has already set up the process.
  case alreadySetup
  /// Neither the options nor the environment name the service.
  case noServiceName
  /// Neither the options nor the environment name the deployment environment.
  case noEnvironment
  /// The deployment environment is not one of `allowed`.
  case invalidEnvironment(String, allowed: [String])
  /// The key of ``PIIMode/hash(key:)`` is too short.
  case hashKeyTooShort
  /// Two application registries have this namespace.
  case duplicateNamespace(String)
  /// `OTEL_PROPAGATORS` names a propagator that libo11y does not have.
  case unknownPropagator(String)
  /// An `OTEL_*_EXPORTER` variable names something other than `otlp` and `none`.
  case unknownExporter(variable: String, name: String)
  /// A log sink did not take the startup summary.
  case startupSummaryRejected(reason: String)

  public var description: String {
    switch self {
    case .alreadySetup: "o11y: already set up"
    case .noServiceName: "o11y: service name required: set serviceName or OTEL_SERVICE_NAME"
    case .noEnvironment:
      "o11y: deployment environment required: set deploymentEnvironment or deployment.environment.name"
    case .invalidEnvironment(let name, let allowed):
      "o11y: deployment environment not in the allowed set: \(goQuote(name.utf8)) "
        + "(allowed: \(allowed.joined(separator: ", ")))"
    case .hashKeyTooShort: "o11y: PIIMode.hash requires a key of at least \(PIIHashKey.minimumByteCount) bytes"
    case .duplicateNamespace(let namespace):
      "o11y: invalid application registry: two declare namespace \(goQuote(namespace.utf8))"
    case .unknownPropagator(let name): "o11y: building propagator: \(goQuote(name.utf8)): unknown propagator"
    case .unknownExporter(let variable, let name):
      "o11y: \(variable): unknown exporter \(goQuote(name.utf8)), want otlp or none"
    case .startupSummaryRejected(let reason): "o11y: startup canary rejected by log pipeline: \(reason)"
    }
  }
}
