#if os(iOS)
  import CLibo11yStart
  import Libo11yRUMEngine

  /// Whether iOS prewarmed this process, or nil when it is not known.
  let processWasPrewarmed: Bool? =
    switch libo11y_prewarm() {
    case LIBO11Y_PREWARM_YES: true
    case LIBO11Y_PREWARM_NO: false
    default: nil
    }
#endif
