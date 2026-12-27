import CLibo11yCurl
import Testing

@testable import Libo11y

@Test func thisPlatformCanExport() {
  #if os(Linux)
    #expect(libo11y_curl_start() == LIBO11Y_CURL_READY)
  #else
    #expect(libo11y_curl_start() == LIBO11Y_CURL_UNUSED)
  #endif
  #expect(TransportProblem.start() == nil)
}
