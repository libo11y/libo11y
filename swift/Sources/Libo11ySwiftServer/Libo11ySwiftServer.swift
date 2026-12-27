#if SwiftServerBridge
  import CoreMetrics
  import Libo11y
  import Tracing
#else
  /// The bridge for swift-distributed-tracing and swift-metrics.
  @available(
    *, unavailable,
    message: "Turn on the SwiftServerBridge trait of the libo11y package dependency to use this product."
  )
  public enum SwiftServerBridge {}
#endif
