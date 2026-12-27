#if OpenTelemetryBridge
  import Libo11y
  import OpenTelemetryApi

  /// Present only with the trait on. M6 replaces it with the bridge.
  public enum OpenTelemetryBridge {
    public static let isEnabled = true
  }
#else
  /// The bridge for code written against `OpenTelemetryApi`.
  @available(
    *, unavailable,
    message: "Turn on the OpenTelemetryBridge trait of the libo11y package dependency to use this product."
  )
  public enum OpenTelemetryBridge {
    // The stand-in has the bridge's entry points, because the compiler reports a missing member
    // before it reports that the type is unavailable.
    public static let isEnabled = false
  }
#endif
