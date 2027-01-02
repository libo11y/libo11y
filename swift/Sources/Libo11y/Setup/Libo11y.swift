import Libo11yPolicy
import Libo11ySpec

/// Use ``Telemetry``. Inside `Libo11y` that name would mean the alias itself, so the alias needs this one.
public typealias _Telemetry = Telemetry
public typealias _SpanData = SpanData
public typealias _MetricData = MetricData
public typealias _Temporality = Temporality

/// Sets libo11y up.
///
/// This type hides the module of its name, so it has aliases for the types of the module. Where `Telemetry` or
/// `AttributeValue` is ambiguous, write `Libo11y.Telemetry` or `Libo11y.AttributeValue`.
public enum Libo11y {
  public typealias Telemetry = _Telemetry
  public typealias SpanData = _SpanData
  public typealias MetricData = _MetricData
  public typealias Temporality = _Temporality
  public typealias AppRegistry = Libo11yPolicy.AppRegistry
  public typealias AppRegistryError = Libo11yPolicy.AppRegistryError
  public typealias AttributeValue = Libo11yPolicy.AttributeValue
  public typealias PIIHashKey = Libo11yPolicy.PIIHashKey
  public typealias PIIMode = Libo11yPolicy.PIIMode
  public typealias Spec = Libo11ySpec.Spec
}
