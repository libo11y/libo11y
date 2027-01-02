import Libo11ySpec

/// What libo11y does with attributes the specification or an application registry classifies as `pii`.
///
/// Attributes are judged by their key. Metrics drop personal data in every mode but ``allow``, because a
/// token for each value would make a time series for each value.
///
/// These are not judged, so keep personal data out of them:
/// - values under keys that neither the specification nor an ``AppRegistry`` classifies
/// - log messages, span names, span status descriptions and event names
/// - the members of a map on a span or a metric, where only the map's own key counts
/// - attributes of an instrumentation scope, baggage, and what a span processor reads when a span starts
@nonexhaustive
public enum PIIMode: Sendable {
  /// Removes the attribute.
  case drop
  /// Replaces the value with a token that is the same for equal values, so records can still be joined.
  /// Nobody without the key can check a guess against a token.
  case hash(key: PIIHashKey)
  /// Sends the value unchanged. Record the reason where you set it.
  case allow
}

/// How many attributes a policy dropped or replaced, for `o11y.schema.violations`.
package struct Violations: Sendable, Equatable {
  package var secret = 0
  package var pii = 0
  /// How many attributes were left out whole because they nest too deep. This breaks no rule.
  package var oversized = 0

  package init() {}

  package var isEmpty: Bool { secret == 0 && pii == 0 }

  /// The counts above zero, by the value of `o11y.rule`.
  package var byRule: [(rule: String, count: Int)] {
    [("secret_attribute", secret), ("pii_attribute", pii)].filter { $0.count > 0 }
  }

  package static func += (left: inout Violations, right: Violations) {
    left.secret += right.secret
    left.pii += right.pii
    left.oversized += right.oversized
  }
}

/// Decides what happens to each attribute of one handle, on every signal.
package struct SensitivityPolicy: Sendable {
  package enum Failure: Error, Equatable {
    case hashKeyTooShort
    case duplicateNamespace(String)
  }

  private let mode: PIIMode
  private let appClasses: [String: Spec.Sensitivity]

  /// Drops personal data and knows no application registry.
  package static let standard = SensitivityPolicy()

  private init() { (mode, appClasses) = (.drop, [:]) }

  package init(mode: PIIMode, registries: [AppRegistry] = []) throws(Failure) {
    if case .hash(let key) = mode, key.bytes.count < PIIHashKey.minimumByteCount { throw .hashKeyTooShort }
    var namespaces: Set<String> = []
    var classes: [String: Spec.Sensitivity] = [:]
    for registry in registries {
      guard namespaces.insert(registry.namespace).inserted else { throw .duplicateNamespace(registry.namespace) }
      for attribute in registry.attributes { classes[attribute.name] = attribute.sensitivity }
    }
    self.mode = mode
    appClasses = classes
  }

  /// The class of `key`, or nil when nothing classifies it. The specification wins, although a registry
  /// cannot claim one of its namespaces.
  package func sensitivity(of key: String) -> Spec.Sensitivity? {
    SpecTables.sensitivity[key] ?? appClasses[key]
  }

  /// Whether a metric may carry `key`. This runs for each attribute of each measurement and counts no
  /// violation.
  package func allowsOnMetric(_ key: String) -> Bool {
    switch sensitivity(of: key) {
    case .secret: return false
    case .pii:
      if case .allow = mode { return true }
      return false
    case .public, .internal, nil: return true
    }
  }

  /// Removes the attributes that a metric may not carry, and those that nest too deep. It counts no violation.
  package func applyToMetric(_ attributes: inout [String: AttributeValue]) {
    for (key, value) in attributes {
      guard allowsOnMetric(key) else {
        attributes[key] = nil
        continue
      }
      guard value.isComposite else { continue }
      var walk = Walk(judgesMembers: false, violations: Violations())
      Self.store(checkMembers(key, value, depth: 0, &walk), at: key, in: &attributes)
    }
  }

  /// Applies the policy to the attributes of a span, an event, a link or a resource. An array or a map
  /// is judged by its own key.
  ///
  /// A map or an array 16 levels down is dropped, and so is what is left of an attribute after 2048 nodes.
  /// The nodes are maps, arrays and members of maps, as in Go. An array of plain values has no bound.
  package func apply(to attributes: inout [String: AttributeValue]) -> Violations {
    apply(to: &attributes, judgesMembers: false)
  }

  /// Applies the policy to the attributes of a log record, with the same bounds. The members of a map are
  /// judged too, each by the path to it, such as `host.ip` for `ip` in `host`.
  package func applyToLog(_ attributes: inout [String: AttributeValue]) -> Violations {
    apply(to: &attributes, judgesMembers: true)
  }

  private func apply(to attributes: inout [String: AttributeValue], judgesMembers: Bool) -> Violations {
    var violations = Violations()
    // The loop reads the dictionary as it was, so changing the original is safe, and one with nothing
    // to change is never copied.
    for (key, value) in attributes {
      let before = violations
      var walk = Walk(judgesMembers: judgesMembers, violations: violations)
      let verdict = check(key, value, depth: 0, &walk)
      violations = walk.violations
      if case .drop = verdict, violations == before { violations.oversized += 1 }
      Self.store(verdict, at: key, in: &attributes)
    }
    return violations
  }

  /// The state of one attribute's walk.
  private struct Walk {
    let judgesMembers: Bool
    var budget = 2048
    var violations: Violations
  }

  private enum Verdict {
    case keep
    case replace(AttributeValue)
    case drop
  }

  private static func store(_ verdict: Verdict, at key: String, in attributes: inout [String: AttributeValue]) {
    switch verdict {
    case .keep: break
    case .replace(let value): attributes[key] = value
    case .drop: attributes[key] = nil
    }
  }

  /// Judges a value by its key alone.
  private func judge(_ key: String, _ value: AttributeValue, _ violations: inout Violations) -> Verdict {
    switch sensitivity(of: key) {
    case .public, .internal, nil: return .keep
    case .secret:
      violations.secret += 1
      return .drop
    case .pii:
      switch mode {
      case .allow: return .keep
      case .drop:
        violations.pii += 1
        return .drop
      case .hash(let hashKey):
        violations.pii += 1
        return .replace(.string(hashKey.token(for: value)))
      }
    }
  }

  /// Judges a value by its key, then what it holds. `depth` counts the maps and arrays around it.
  private func check(_ key: String, _ value: AttributeValue, depth: Int, _ walk: inout Walk) -> Verdict {
    if depth == 0 || walk.judgesMembers {
      let verdict = judge(key, value, &walk.violations)
      guard case .keep = verdict else { return verdict }
    }
    return checkMembers(key, value, depth: depth, &walk)
  }

  /// Checks the members of a map or an array held under `key`. One left empty is dropped.
  ///
  /// The budget is Go's: one node for each map and array, one for each member of a map, and one more
  /// for a map or an array inside an array.
  private func checkMembers(_ key: String, _ value: AttributeValue, depth: Int, _ walk: inout Walk) -> Verdict {
    guard value.isComposite else { return .keep }
    func spend() -> Bool {
      walk.budget -= 1
      return walk.budget >= 0
    }
    guard depth < 16, spend() else { return .drop }

    if case .map(let members) = value {
      var kept: [String: AttributeValue] = [:]
      var changed = false
      for name in members.keysInByteOrder(first: walk.budget + 1) {
        guard spend() else {
          changed = true
          break
        }
        guard let member = members[name] else { continue }
        // Under an empty key, a member is judged by its own name.
        switch check(key.isEmpty ? name : key + "." + name, member, depth: depth + 1, &walk) {
        case .keep: kept[name] = member
        case .replace(let replacement):
          kept[name] = replacement
          changed = true
        case .drop: changed = true
        }
      }
      return !changed ? .keep : kept.isEmpty ? .drop : .replace(.map(kept))
    }

    guard case .array(let elements) = value, elements.contains(where: \.isComposite) else { return .keep }
    var kept: [AttributeValue] = []
    var changed = false
    for element in elements {
      if element.isComposite, !spend() {
        changed = true
        break
      }
      switch checkMembers(key, element, depth: depth + 1, &walk) {
      case .keep: kept.append(element)
      case .replace(let replacement):
        kept.append(replacement)
        changed = true
      case .drop: changed = true
      }
    }
    return !changed ? .keep : kept.isEmpty ? .drop : .replace(.array(kept))
  }
}
