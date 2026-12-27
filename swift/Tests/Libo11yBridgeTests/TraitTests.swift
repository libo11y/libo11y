import Foundation
import Testing

#if OpenTelemetryBridge
  import Libo11yOpenTelemetry
#endif
#if SwiftServerBridge
  import Libo11ySwiftServer
#endif

/// The traits this build has on, each proven by a symbol that exists only then.
private var enabled: [String] {
  var traits: [String] = []
  #if OpenTelemetryBridge
    if OpenTelemetryBridge.isEnabled { traits.append("OpenTelemetryBridge") }
  #endif
  #if SwiftServerBridge
    if SwiftServerBridge.isEnabled { traits.append("SwiftServerBridge") }
  #endif
  return traits
}

/// swift-check.sh names the traits it turned on, so a run that lost them fails.
@Test(.enabled(if: ProcessInfo.processInfo.environment["LIBO11Y_EXPECT_TRAITS"] != nil))
func theExpectedTraitsAreOn() {
  let expected = ProcessInfo.processInfo.environment["LIBO11Y_EXPECT_TRAITS"] ?? ""
  #expect(enabled.joined(separator: ",") == expected)
}
