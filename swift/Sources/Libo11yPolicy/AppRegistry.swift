import Libo11ySpec

/// The attributes an application declares for itself, so libo11y can treat them like its own: a `secret`
/// one is always dropped, and a `pii` one is handled as the ``PIIMode`` says.
///
/// Declare a registry in code, or read the YAML file that the other libo11y implementations use with
/// `Libo11yRegistry`. Both apply the same rules, so an `AppRegistry` is always valid.
///
/// ```swift
/// let registry = try AppRegistry(
///   namespace: "shop",
///   attributes: [
///     .init("shop.customer.email", type: .string, sensitivity: .pii, cardinality: .unbounded)
///   ])
/// ```
public struct AppRegistry: Sendable, Hashable {
  /// The type of an attribute's values.
  @nonexhaustive
  public enum ValueType: String, CaseIterable, Sendable {
    case string, boolean, int, double
    case strings = "string[]"
    case booleans = "boolean[]"
    case ints = "int[]"
    case doubles = "double[]"
  }

  /// How many different values an attribute can have.
  @nonexhaustive
  public enum Cardinality: String, CaseIterable, Sendable {
    /// One of the attribute's declared values.
    case enumerated = "enum"
    /// A small number, such as one for each region.
    case bounded
    /// No useful limit, such as an identifier.
    case unbounded
  }

  /// One attribute.
  public struct Attribute: Sendable, Hashable {
    public let name: String
    public let type: ValueType
    public let sensitivity: Spec.Sensitivity
    public let cardinality: Cardinality
    /// The allowed values of an ``Cardinality/enumerated`` attribute.
    public let values: [String]
    public let brief: String

    public init(
      _ name: String, type: ValueType, sensitivity: Spec.Sensitivity, cardinality: Cardinality,
      values: [String] = [], brief: String = ""
    ) {
      self.name = name
      self.type = type
      self.sensitivity = sensitivity
      self.cardinality = cardinality
      self.values = values
      self.brief = brief
    }

    /// The rules tell values apart by their bytes, and so does this.
    public static func == (left: Attribute, right: Attribute) -> Bool {
      left.name.hasSameBytes(as: right.name) && left.type == right.type && left.sensitivity == right.sensitivity
        && left.cardinality == right.cardinality && left.brief.hasSameBytes(as: right.brief)
        && left.values.elementsEqual(right.values) { $0.hasSameBytes(as: $1) }
    }
  }

  /// The first part of every attribute's name.
  public let namespace: String
  /// The attributes, in the byte order of their names.
  public let attributes: [Attribute]

  /// Checks the declaration against every rule, and throws ``AppRegistryError/invalid(_:)`` with all
  /// the rules it breaks.
  public init(namespace: String, attributes: [Attribute]) throws(AppRegistryError) {
    let document = RegistryDocument(
      schema: Array(SpecTables.appRegistrySchema.utf8), namespace: Array(namespace.utf8),
      attributes: attributes.map {
        .init(
          name: Array($0.name.utf8), type: Array($0.type.rawValue.utf8),
          sensitivity: Array($0.sensitivity.rawValue.utf8), cardinality: Array($0.cardinality.rawValue.utf8),
          values: $0.values.map { Array($0.utf8) }, brief: Array($0.brief.utf8))
      })
    try self.init(document)
  }

  /// Checks a decoded registry file.
  package init(_ document: RegistryDocument) throws(AppRegistryError) {
    let violations = document.violations()
    guard violations.isEmpty else { throw .invalid(violations) }
    namespace = String(decoding: document.namespace, as: UTF8.self)
    attributes = document.attributes.compactMap { attribute in
      // The rules have checked that each of these names a case.
      guard let type = ValueType(rawValue: String(decoding: attribute.type, as: UTF8.self)),
        let sensitivity = Spec.Sensitivity(rawValue: String(decoding: attribute.sensitivity, as: UTF8.self)),
        let cardinality = Cardinality(rawValue: String(decoding: attribute.cardinality, as: UTF8.self))
      else { return nil }
      return Attribute(
        String(decoding: attribute.name, as: UTF8.self), type: type, sensitivity: sensitivity,
        cardinality: cardinality, values: attribute.values.map { String(decoding: $0, as: UTF8.self) },
        brief: String(decoding: attribute.brief, as: UTF8.self))
    }
  }
}

/// Why an application registry was refused.
@nonexhaustive
public enum AppRegistryError: Error, Sendable, Equatable, CustomStringConvertible {
  /// The file could not be read.
  case unreadable(String)
  /// The file is not a registry. `line` counts from 1 and is nil when no one line is at fault.
  case malformed(Malformation, line: Int?, reason: String)
  /// The registry breaks these rules, which are in a fixed order.
  case invalid([Violation])

  /// What is wrong with a file that is not a registry.
  @nonexhaustive
  public enum Malformation: String, Sendable {
    /// It has no YAML document.
    case empty
    /// It has more than one YAML document. A `---` at the end starts one.
    case secondDocument = "second-document"
    /// A mapping has one key twice.
    case duplicateKey = "duplicate-key"
    /// It has a key that no registry has.
    case unknownKey = "unknown-key"
    /// A value has the wrong YAML type.
    case type
    /// It is not valid YAML 1.1.
    case syntax
  }

  /// One rule that a registry breaks.
  public struct Violation: Sendable, Equatable, CustomStringConvertible {
    /// The rule's ID in docs/SPEC.md, section 8, such as `libo11y_attr_naming`.
    public let rule: String
    /// The attribute, or nil for a rule about the whole registry.
    public let attribute: String?
    public let detail: String

    public var description: String {
      // An attribute can have an empty name. Go then writes the violation like one of the registry.
      guard let attribute, !attribute.isEmpty else { return "\(rule): \(detail)" }
      return "\(rule): attribute \(attribute): \(detail)"
    }
  }

  public var description: String {
    switch self {
    case .unreadable(let reason): "reading application registry: \(reason)"
    case .malformed(_, let line?, let reason): "parsing application registry: line \(line): \(reason)"
    case .malformed(_, nil, let reason): "parsing application registry: \(reason)"
    case .invalid(let violations):
      "invalid application registry: " + violations.map(\.description).joined(separator: "; ")
    }
  }
}
