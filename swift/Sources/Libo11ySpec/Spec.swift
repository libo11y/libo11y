/// The libo11y telemetry specification: attribute keys, event and metric names, and closed value sets.
///
/// The names come from the registry that every libo11y implementation is generated from.
public enum Spec {
  /// How the redaction layer treats an attribute.
  @nonexhaustive
  public enum Sensitivity: String, CaseIterable, Sendable {
    /// Safe to send anywhere.
    case `public`
    /// Operational detail that stays inside the organization.
    case `internal`
    /// Personal data, which libo11y drops, hashes or keeps as the PII mode says.
    case pii
    /// A credential or another secret, which libo11y always drops.
    case secret
  }
}

/// How strongly the specification asks for an attribute.
package enum Requirement: Sendable {
  case required, conditionallyRequired, recommended, optIn
}

/// The kind of a registered metric.
package enum Instrument: Sendable {
  case counter, upDownCounter, histogram, gauge
}

/// One resource attribute's place in the taxonomy.
package struct ResourceAttribute: Sendable {
  package let key: String
  package let tier: String
  package let requirement: Requirement
  /// Where the value comes from, such as `option-or-env`.
  package let source: String
  /// `identifying` or `descriptive`.
  package let role: String
}

/// What a registered event must carry.
package struct EventInfo: Sendable {
  package let name: String
  package let required: [String]
  /// Keys that need at least one `<template>.<key>` attribute each.
  package let requiredTemplates: [String]
}

/// A registered metric.
package struct MetricInfo: Sendable {
  package let name: String
  package let instrument: Instrument
  package let unit: String
}
