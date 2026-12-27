import Testing

// The bridge products are empty until M6. This suite proves that the package resolves and builds its
// bridge targets with the traits off and on.
@Test func bridgesBuild() {
  #if OpenTelemetryBridge && SwiftServerBridge
    #expect(Bool(true), "both bridges built")
  #endif
}
