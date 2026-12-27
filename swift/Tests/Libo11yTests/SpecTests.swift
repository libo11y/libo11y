import Testing

@testable import Libo11ySpec

@Suite struct SpecTests {
  @Test func classifiesKeysAsTheRegistryDoes() {
    #expect(SpecTables.sensitivity["host.ip"] == .pii)
    #expect(SpecTables.sensitivity["http.request.header.authorization"] == .secret)
    #expect(SpecTables.sensitivity[Spec.Attr.k8sPodUID] == .internal)
    #expect(SpecTables.sensitivity["checkout.order.id"] == nil)
  }

  @Test func namesTheVersionItsSchemaDescribes() {
    #expect(Spec.schemaURL.hasSuffix("/" + Spec.version))
  }

  @Test func environmentCasesAreTheBaseValues() {
    #expect(Spec.Environment.allCases.map(\.rawValue) == SpecTables.environmentValues)
  }

  @Test func tablesReferToEachOther() {
    let keys = Set(SpecTables.resource.map(\.key))
    #expect(!SpecTables.requiredTier0.isEmpty)
    #expect(keys.isSuperset(of: SpecTables.requiredTier0))
    #expect(SpecTables.events.contains { $0.name == Spec.Event.telemetryDropped })
    #expect(SpecTables.metrics.contains { $0.name == Spec.Metric.schemaViolations && $0.instrument == .counter })
    #expect(SpecTables.rumSpanRequired["view"]?.isEmpty == false)
  }

  @Test func printableRangesAreSorted() {
    #expect(goPrintRanges.count.isMultiple(of: 2))
    #expect(zip(goPrintRanges, goPrintRanges.dropFirst()).allSatisfy { $0 <= $1 })
  }
}
