import CLibo11yStart
import Testing

@Test func prewarmIsUnknownOnlyWhereThePlatformDoesNotSay() {
  #if os(iOS)
    #expect(libo11y_prewarm() != LIBO11Y_PREWARM_UNKNOWN)
  #else
    #expect(libo11y_prewarm() == LIBO11Y_PREWARM_UNKNOWN)
  #endif
}
