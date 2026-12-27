import CLibo11yStart
import Testing

@testable import Libo11yRUM

@Suite struct StartTests {
  @Test func readsEachValueOfTheVariable() {
    #expect(libo11y_parse_prewarm("1") == LIBO11Y_PREWARM_YES)
    #expect(libo11y_parse_prewarm(nil) == LIBO11Y_PREWARM_NO)
    #expect(libo11y_parse_prewarm("0") == LIBO11Y_PREWARM_UNKNOWN)
    #expect(libo11y_parse_prewarm("") == LIBO11Y_PREWARM_UNKNOWN)
  }

  @Test func thisProcessWasNotPrewarmed() {
    #if os(iOS)
      #expect(processWasPrewarmed == false)
    #else
      #expect(processWasPrewarmed == nil)
    #endif
  }
}
