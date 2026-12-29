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
  /// An `OTEL_EXPORTER_OTLP_*PROTOCOL` variable names something other than `http/protobuf`.
  case unsupportedProtocol(variable: String, name: String)
  /// An `OTEL_EXPORTER_OTLP_*ENDPOINT` variable has no `http` or `https` URL that libo11y can use. `endpoint` has
  /// no user information and no query.
  case invalidEndpoint(variable: String, endpoint: String)
  /// The file that this variable names cannot be read, or has no certificate or key in PEM form. A key with a
  /// password cannot be used either.
  case invalidCertificate(variable: String, path: String)
  /// This variable is set, and the other half of the client certificate is not.
  case incompleteClientCertificate(variable: String)
  /// This variable names a client certificate, which libo11y can use only on Linux.
  case unsupportedClientCertificate(variable: String)
  /// The libcurl of this system must start before the process has a second thread. Call
  /// ``Libo11y/prepare()`` first in `main`, before the first `await`.
  case startedTooLate
  /// The exporters cannot run in this process.
  case exportUnavailable(reason: String)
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
    case .unsupportedProtocol(let variable, let name):
      "o11y: \(variable): unsupported protocol \(goQuote(name.utf8)), want http/protobuf"
    case .invalidEndpoint(let variable, let endpoint):
      "o11y: \(variable): not an http or https URL: \(goQuote(endpoint.utf8))"
    case .invalidCertificate(let variable, let path):
      "o11y: \(variable): no usable certificate or key in \(goQuote(path.utf8))"
    case .incompleteClientCertificate(let variable):
      "o11y: \(variable): a client certificate needs both a certificate and a key"
    case .unsupportedClientCertificate(let variable):
      "o11y: \(variable): client certificates are supported only on Linux"
    case .startedTooLate:
      "o11y: this libcurl must start before the process has a second thread: call Libo11y.prepare() first in main, before any await"
    case .exportUnavailable(let reason): "o11y: cannot export: \(reason)"
    case .startupSummaryRejected(let reason): "o11y: startup canary rejected by log pipeline: \(reason)"
    }
  }
}
