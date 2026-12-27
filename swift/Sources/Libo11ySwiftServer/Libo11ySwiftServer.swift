#if SwiftServerBridge
  import CoreMetrics
  import Libo11y
  import Tracing

  /// Present only with the trait on. M6 replaces it with the bridge.
  public enum SwiftServerBridge {
    public static let isEnabled = true
  }
#else
  /// The bridge for swift-distributed-tracing and swift-metrics.
  @available(
    *, unavailable,
    message: "Turn on the SwiftServerBridge trait of the libo11y package dependency to use this product."
  )
  public enum SwiftServerBridge {
    // The stand-in has the bridge's entry points, because the compiler reports a missing member
    // before it reports that the type is unavailable.
    public static let isEnabled = false
  }
#endif
