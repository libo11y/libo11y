import Foundation
import Libo11yPolicy
import Libo11ySpec
import Logging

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

    /// Which traces are recorded. It replaces `OTEL_TRACES_SAMPLER`, and without either every trace is that
    /// starts here.
    public var sampler: Telemetry.Sampler?

    /// The lowest level that a logger writes, until the application changes it on the logger.
    public var logLevel = Logger.Level.info
    /// Whether each log record is also a line of JSON on standard output, or an entry in the unified log on
    /// iOS. It is off by default on iOS.
    public var writesLogsToConsole = {
      #if os(iOS)
        false
      #else
        true
      #endif
    }()
    /// More places that get every log record.
    public var logSinks: [any Telemetry.LogSink] = []
    /// Changes or removes attributes of log records, for data that the sensitivity policy does not know. It
    /// is called for every value that is not a map, on the thread that logs, and before the policy. Return
    /// nil to remove the attribute.
    public var replaceLogAttribute: (@Sendable (Telemetry.LogAttribute) -> Telemetry.LogAttribute?)?

    /// Changes the metrics that instruments make, such as the buckets of a histogram.
    public var metricViews: [Telemetry.MetricView] = []
    /// Which measurements become exemplars. It replaces `OTEL_METRICS_EXEMPLAR_FILTER`, and without either it is those
    /// in a sampled span.
    public var exemplarFilter: Telemetry.ExemplarFilter?
    /// Whether libo11y measures the processor time, the memory, the threads and the open files of this process. It
    /// does so only on macOS and Linux.
    public var collectsProcessMetrics = true

    /// Whether ``Libo11y/setup(_:)`` writes its configuration as the event `o11y.telemetry.configured`. That
    /// also checks the log sinks: when one throws, setup fails.
    public var writesStartupSummary = true
    /// Gets the problems of libo11y itself, such as a failed export. It must not log through libo11y. By
    /// default they go to standard error, or to the unified log on iOS, a few at a time. Those of an export come
    /// one after another on a queue of their own.
    public var errorHandler: (@Sendable (any Error) -> Void)?

    /// Processors that replace the exporters, for `Libo11yTesting`.
    package var spanProcessors: [any TelemetryProcessor<SpanData>] = []
    package var logProcessors: [any TelemetryProcessor<Telemetry.LogRecord>] = []
    package var metricReaders: [any MetricReader] = []

    public init(
      serviceName: String? = nil, serviceVersion: String? = nil, deploymentEnvironment: Spec.Environment? = nil
    ) {
      self.serviceName = serviceName
      self.serviceVersion = serviceVersion
      self.deploymentEnvironment = deploymentEnvironment?.rawValue
    }
  }
}
