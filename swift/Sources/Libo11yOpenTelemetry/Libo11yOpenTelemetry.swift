#if OpenTelemetryBridge
  import Libo11y
  import OpenTelemetryApi
#else
  /// The bridge for code written against `OpenTelemetryApi`.
  @available(
    *, unavailable,
    message: "Turn on the OpenTelemetryBridge trait of the libo11y package dependency to use this product."
  )
  public enum OpenTelemetryBridge {}
#endif
