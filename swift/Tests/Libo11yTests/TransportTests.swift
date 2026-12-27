import CLibo11yCurl
import Testing

@testable import Libo11y

@Test func thisPlatformCanExport() {
  #if os(Linux)
    // The test runner has threads, so a libcurl that must start before them refuses here.
    // swift-curl-host_test.sh covers both answers.
    let problem = TransportProblem.start()
    #expect(problem == nil || problem == .startedTooLate)
    #expect((libo11y_curl_start() == LIBO11Y_CURL_READY) == (problem == nil))
  #else
    #expect(libo11y_curl_start() == LIBO11Y_CURL_UNUSED)
    #expect(TransportProblem.start() == nil)
  #endif
}
