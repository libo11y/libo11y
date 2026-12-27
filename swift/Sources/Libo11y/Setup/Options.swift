import Foundation
import Libo11yPolicy
import Libo11ySpec

extension Libo11y {
  /// Where libo11y reads the `OTEL_*` variables. An option always wins over a variable, except that
  /// `OTEL_SDK_DISABLED=true` turns every export off.
  @nonexhaustive
  public enum Environment: Sendable {
    /// The environment of the process.
    case process
    /// These variables, and nothing else.
    case values([String: String])
    /// No variables. The options and the defaults decide everything.
    case hermetic

    /// The variables, without the empty ones, which count as unset.
    var variables: [String: String] {
      switch self {
      case .process: ProcessInfo.processInfo.environment.filter { !$0.value.isEmpty }
      case .values(let values): values.filter { !$0.value.isEmpty }
      case .hermetic: [:]
      }
    }
  }

  /// What ``Libo11y/setup(_:)`` builds.
  public struct Options: Sendable {
    /// The `service.name`. It is required here or in `OTEL_SERVICE_NAME`.
    public var serviceName: String?
    public var serviceVersion: String?
    public var serviceNamespace: String?
    /// The `deployment.environment.name`. It is required here or in `OTEL_RESOURCE_ATTRIBUTES`, and must
    /// be one of `Spec.Environment` or of ``additionalEnvironments``.
    public var deploymentEnvironment: String?
    /// Deployment environments that are allowed beside those of `Spec.Environment`.
    public var additionalEnvironments: [String] = []
    /// Whether a missing or invalid service name or environment is an error. While you move an application
    /// to libo11y, turn this off to count them on `o11y.schema.violations` instead.
    public var requiresIdentity = true
    /// More attributes of the resource. They win over what libo11y and the environment find.
    public var resourceAttributes: [String: AttributeValue] = [:]
    public var environment = Environment.process
    public var piiMode = PIIMode.drop
    /// The application's own attributes.
    public var appRegistries: [AppRegistry] = []
    /// Replaces the W3C trace context and baggage propagators, and `OTEL_PROPAGATORS`.
    public var propagators: [any Telemetry.Propagator]?
    /// Whether baggage with a key may leave the process. By default all of it may.
    public var allowsBaggage: @Sendable (_ key: String) -> Bool = { _ in true }

    public init(
      serviceName: String? = nil, serviceVersion: String? = nil, deploymentEnvironment: Spec.Environment? = nil
    ) {
      self.serviceName = serviceName
      self.serviceVersion = serviceVersion
      self.deploymentEnvironment = deploymentEnvironment?.rawValue
    }
  }
}
