import Libo11yPolicy
import Libo11ySpec

/// Sets libo11y up.
///
/// This type hides the module of its name, so it has aliases for the types that other modules also use.
/// Where `AttributeValue` is ambiguous, write `Libo11y.AttributeValue`.
public enum Libo11y {
  public typealias AppRegistry = Libo11yPolicy.AppRegistry
  public typealias AppRegistryError = Libo11yPolicy.AppRegistryError
  public typealias AttributeValue = Libo11yPolicy.AttributeValue
  public typealias PIIHashKey = Libo11yPolicy.PIIHashKey
  public typealias PIIMode = Libo11yPolicy.PIIMode
  public typealias Spec = Libo11ySpec.Spec
}
