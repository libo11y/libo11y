import Libo11ySpec

/// An application registry before its rules are checked. The text is UTF-8 bytes, because Swift compares
/// strings by their characters and the rules compare them as Go does.
package struct RegistryDocument: Equatable {
  package struct Attribute: Equatable {
    package var name: [UInt8]
    package var type: [UInt8]
    package var sensitivity: [UInt8]
    package var cardinality: [UInt8]
    package var values: [[UInt8]]
    package var brief: [UInt8]

    package init(
      name: [UInt8] = [], type: [UInt8] = [], sensitivity: [UInt8] = [], cardinality: [UInt8] = [],
      values: [[UInt8]] = [], brief: [UInt8] = []
    ) {
      self.name = name
      self.type = type
      self.sensitivity = sensitivity
      self.cardinality = cardinality
      self.values = values
      self.brief = brief
    }
  }

  let schema: [UInt8]
  let namespace: [UInt8]
  /// In the byte order of their names.
  let attributes: [Attribute]

  package init(schema: [UInt8], namespace: [UInt8], attributes: [Attribute]) {
    self.schema = schema
    self.namespace = namespace
    self.attributes = attributes.sorted { $0.name.lexicographicallyPrecedes($1.name) }
  }

  /// Every rule the registry breaks, with Go's words and in Go's order: first those about the whole
  /// registry, then each attribute's.
  ///
  /// The list ends early once its text is longer than a megabyte. A message can repeat a long name, so a
  /// small file could otherwise fill the memory of a phone.
  func violations() -> [AppRegistryError.Violation] {
    var found: [AppRegistryError.Violation] = []
    func fail(_ rule: String, _ detail: String) {
      found.append(.init(rule: rule, attribute: nil, detail: detail))
    }

    let namespaceText = String(decoding: namespace, as: UTF8.self)
    if !schema.elementsEqual(SpecTables.appRegistrySchema.utf8) {
      let want = goQuote(SpecTables.appRegistrySchema.utf8)
      fail("libo11y_app_schema_unknown", "schema \(goQuote(schema)), want \(want)")
    }
    if !isSegment(namespace[...]) {
      fail("libo11y_app_namespace_invalid", "namespace \(goQuote(namespace)) is not one snake_case segment")
    } else if SpecTables.appReservedNamespaces.contains(namespaceText) {
      let owners = "libo11y, OpenTelemetry, or semconv"
      fail("libo11y_app_namespace_reserved", "namespace \(goQuote(namespace)) belongs to \(owners)")
    }
    if attributes.isEmpty { fail("libo11y_app_attributes_empty", "the registry declares no attributes") }

    var room = (1 << 20) - found.reduce(0) { $0 + $1.length }
    for (index, attribute) in attributes.enumerated() where room > 0 {
      let repeated = index > 0 && attributes[index - 1].name == attribute.name
      found += violations(of: attribute, repeated: repeated, namespaceText, &room)
    }
    return found
  }

  private func violations(
    of attribute: Attribute, repeated: Bool, _ namespaceText: String, _ room: inout Int
  ) -> [AppRegistryError.Violation] {
    var found: [AppRegistryError.Violation] = []
    let name = String(decoding: attribute.name, as: UTF8.self)
    func fail(_ rule: String, _ detail: String) {
      let violation = AppRegistryError.Violation(rule: rule, attribute: name, detail: detail)
      found.append(violation)
      room -= violation.length
    }
    func names<Case: RawRepresentable & CaseIterable>(_ text: [UInt8], _: Case.Type) -> Bool
    where Case.RawValue == String {
      Case.allCases.contains { text.elementsEqual($0.rawValue.utf8) }
    }

    // Only a registry declared in code can do this. A file has a mapping of attributes.
    if repeated { fail("libo11y_app_attr_duplicate", "declared more than once") }
    if !attribute.name.starts(with: namespace + [UInt8(ascii: ".")]) {
      fail("libo11y_app_attr_outside_namespace", "not under the \(namespaceText) namespace")
    }
    let segments = attribute.name.split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false)
    if segments.count < 2 || !segments.allSatisfy(isSegment) {
      fail("libo11y_attr_naming", "not a dotted snake_case name with at least two segments")
    }
    if !names(attribute.type, AppRegistry.ValueType.self) {
      fail("libo11y_app_type_unknown", "type \(goQuote(attribute.type))")
    }
    if attribute.sensitivity.isEmpty {
      fail("libo11y_sensitivity_missing", "no sensitivity class")
    } else if !names(attribute.sensitivity, Spec.Sensitivity.self) {
      fail("libo11y_sensitivity_unknown", "sensitivity \(goQuote(attribute.sensitivity))")
    }
    if attribute.cardinality.isEmpty {
      fail("libo11y_cardinality_missing", "no cardinality budget")
    } else if !names(attribute.cardinality, AppRegistry.Cardinality.self) {
      fail("libo11y_cardinality_unknown", "cardinality \(goQuote(attribute.cardinality))")
    }
    let isEnum = attribute.cardinality.elementsEqual(AppRegistry.Cardinality.enumerated.rawValue.utf8)
    if isEnum, attribute.values.isEmpty {
      fail("libo11y_app_enum_values_missing", "an enum declares its values")
    } else if !isEnum, !attribute.values.isEmpty {
      fail("libo11y_app_values_without_enum", "values need cardinality enum")
    }
    var seen: Set<[UInt8]> = []
    for value in attribute.values where room > 0 {
      let trimmed = goTrimSpace(value)
      if trimmed.count != value.count { fail("libo11y_enum_value_whitespace", "value \(goQuote(value))") }
      if !seen.insert(trimmed).inserted { fail("libo11y_enum_duplicate_value", "value \(goQuote(value))") }
    }
    return found
  }
}

extension AppRegistryError.Violation {
  /// The bytes it takes in the description of the error, with the separator after it.
  fileprivate var length: Int { description.utf8.count + 2 }
}

/// Whether `text` is one snake_case word: `^[a-z][a-z0-9]*(_[a-z0-9]+)*$`.
private func isSegment(_ text: ArraySlice<UInt8>) -> Bool {
  guard let first = text.first, (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(first) else { return false }
  return text.split(separator: UInt8(ascii: "_"), omittingEmptySubsequences: false).allSatisfy { word in
    !word.isEmpty
      && word.allSatisfy {
        (UInt8(ascii: "a")...UInt8(ascii: "z")).contains($0) || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0)
      }
  }
}
