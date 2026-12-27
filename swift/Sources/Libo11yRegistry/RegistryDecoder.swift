import Libo11yPolicy

/// Decodes a registry file as gopkg.in/yaml.v3 decodes it into Go's struct with unknown keys refused.
///
/// yaml.v3 notes a duplicate key, an unknown key or a value of the wrong type and goes on, and the first
/// of those three kinds names the failure. An alias that contains itself, too many aliases, a bad merge
/// and a tag that does not fit its text stop it at once.
struct RegistryDecoder {
  private let nodes: [YAMLDocument.Node]
  /// The first problem of each kind that did not stop decoding.
  private var problems: [AppRegistryError.Malformation: YAMLError] = [:]
  private var visits = 0
  private var visitsThroughAliases = 0
  /// The aliases being followed.
  private var following: Set<Int> = []
  /// What each scalar resolved to, and whether each mapping repeats a key. A file can visit one node very
  /// many times through aliases.
  private var scalars: [Int: Scalar] = [:]
  private var repeatedKeys: [Int: YAMLError?] = [:]

  private struct Scalar {
    let kind: YAMLScalarKind
    let text: [UInt8]
  }

  private struct Registry {
    var schema: [UInt8] = []
    var namespace: [UInt8] = []
    /// nil when the file sets no attributes.
    var attributes: [[UInt8]: RegistryDocument.Attribute]?
  }

  private init(_ nodes: [YAMLDocument.Node]) {
    self.nodes = nodes
  }

  static func decode(_ raw: [UInt8]) throws(YAMLError) -> RegistryDocument {
    var document = YAMLDocument(try decodeYAMLText(raw))
    guard let root = try document.next() else {
      throw YAMLError(kind: .empty, reason: "application registry is empty", line: nil)
    }
    var decoder = RegistryDecoder(document.nodes)
    // yaml.v3 counts the document as a node.
    try decoder.countVisit()
    let registry = try decoder.readRegistry(root)
    for kind in [.duplicateKey, .unknownKey, .type] as [AppRegistryError.Malformation] {
      if let problem = decoder.problems[kind] { throw problem }
    }
    // A second document is refused even when it is empty, and an error in it is a syntax error.
    if let second = try document.next() {
      let reason = "an application registry holds one YAML document, found a second"
      throw YAMLError(kind: .secondDocument, reason: reason, line: document.nodes[second].line)
    }
    return RegistryDocument(
      schema: registry.schema, namespace: registry.namespace, attributes: Array((registry.attributes ?? [:]).values))
  }

  // MARK: Problems

  private mutating func note(_ kind: AppRegistryError.Malformation, _ reason: String, _ node: Int) {
    if problems[kind] == nil { problems[kind] = YAMLError(kind: kind, reason: reason, line: nodes[node].line) }
  }

  private func failure(_ reason: String, _ node: Int) -> YAMLError {
    YAMLError(reason: reason, line: nodes[node].line)
  }

  /// yaml.v3's guard against a small file that aliases blow up. Past 1000 visits, the share that aliases
  /// cause is limited, and the limit falls from 99% to 10% as the count grows.
  private mutating func countVisit() throws(YAMLError) {
    visits += 1
    if !following.isEmpty { visitsThroughAliases += 1 }
    guard visitsThroughAliases > 100, visits > 1000 else { return }
    let growth = min(max((Double(visits) - 400_000) / 3_600_000, 0), 1)
    if Double(visitsThroughAliases) / Double(visits) > 0.99 - 0.89 * growth {
      throw YAMLError(reason: "document contains excessive aliasing", line: nil)
    }
  }

  // MARK: Nodes

  /// Starts reading `node` and returns the node it stands for, which differs for an alias. Call `close`
  /// with `node` when it is read.
  private mutating func open(_ node: Int) throws(YAMLError) -> Int {
    try countVisit()
    // An alias never stands for another alias.
    guard let target = nodes[node].target else { return node }
    guard following.insert(node).inserted else {
      throw failure("anchor '\(text(nodes[node].text))' value contains itself", node)
    }
    try countVisit()
    return target
  }

  private mutating func close(_ node: Int) {
    if nodes[node].target != nil { following.remove(node) }
  }

  private mutating func resolve(_ node: Int) throws(YAMLError) -> Scalar {
    if let known = scalars[node] { return known }
    let scalar = nodes[node]
    var result = Scalar(kind: .string, text: scalar.text)
    if !scalar.isMarkedString {
      guard let (kind, tag) = resolveYAML(tag: scalar.tag, scalar.text) else {
        // Go's test names a failure by the words of its message, which quotes the text and the tag.
        let namesDuplicate = [scalar.text, scalar.tag].contains { text($0).contains("already defined") }
        throw YAMLError(
          kind: namesDuplicate ? .duplicateKey : .syntax,
          reason: "cannot decode '\(text(scalar.text))' as a \(text(scalar.tag))", line: scalar.line)
      }
      if tag == YAMLTag.binary {
        guard let bytes = decodeBase64(scalar.text) else {
          throw failure("!!binary value contains invalid base64 data", node)
        }
        result = Scalar(kind: .string, text: bytes)
      } else {
        result = Scalar(kind: kind, text: scalar.text)
      }
    }
    scalars[node] = result
    return result
  }

  /// Notes that `node` cannot be read as `expected`.
  private mutating func noteWrongType(_ node: Int, _ expected: String) {
    let tag = text(nodes[node].tag)
    note(.type, "cannot read \(tag) as \(expected)", node)
    // Go's test looks for these words in the message, which names the tag.
    if tag.contains("already defined") { note(.duplicateKey, "cannot read \(tag) as \(expected)", node) }
    if tag.contains("not found in type") { note(.unknownKey, "cannot read \(tag) as \(expected)", node) }
  }

  /// Whether `node` is a mapping that can be read. One that has a key twice is not.
  private mutating func isMapping(_ node: Int, _ expected: String) -> Bool {
    guard nodes[node].kind == .mapping else {
      noteWrongType(node, expected)
      return false
    }
    if let known = repeatedKeys[node] { return known == nil }
    var seen: Set<[UInt8]> = []
    var repeated: YAMLError?
    for (key, _) in pairs(of: node) {
      // yaml.v3 compares the kind and the text of two keys. A collection has no text.
      let kind: UInt8 =
        switch nodes[key].kind {
        case .scalar: 0
        case .alias: 1
        case .sequence: 2
        case .mapping: 3
        }
      if !seen.insert([kind] + nodes[key].text).inserted {
        let reason = "mapping key \(goQuote(nodes[key].text)) already defined"
        repeated = YAMLError(kind: .duplicateKey, reason: reason, line: nodes[key].line)
        break
      }
    }
    repeatedKeys[node] = .some(repeated)
    if let repeated, problems[.duplicateKey] == nil { problems[.duplicateKey] = repeated }
    return repeated == nil
  }

  private func pairs(of node: Int) -> [(key: Int, value: Int)] {
    let children = nodes[node].children
    return stride(from: 0, to: children.count - 1, by: 2).map { (children[$0], children[$0 + 1]) }
  }

  private func isNull(_ node: Int) -> Bool {
    let node = nodes[node].target ?? node
    return nodes[node].kind == .scalar && nodes[node].tag == YAMLTag.null
  }

  // MARK: Values

  /// The text of any scalar, or nil for a null and for a node that is not a scalar.
  private mutating func readString(_ node: Int) throws(YAMLError) -> [UInt8]? {
    let target = try open(node)
    defer { close(node) }
    if nodes[target].kind == .scalar {
      let scalar = try resolve(target)
      return scalar.kind == .null ? nil : scalar.text
    }
    // yaml.v3 looks for a repeated key before it looks at what the mapping is for.
    if nodes[target].kind != .mapping || isMapping(target, "a string") { noteWrongType(target, "a string") }
    return nil
  }

  private mutating func readString(_ node: Int, into value: inout [UInt8]) throws(YAMLError) {
    if let read = try readString(node) { value = read }
  }

  private mutating func readStrings(_ node: Int, into values: inout [[UInt8]]) throws(YAMLError) {
    let target = try open(node)
    defer { close(node) }
    switch nodes[target].kind {
    case .sequence:
      values = []
      for item in nodes[target].children {
        if let value = try readString(item) { values.append(value) }
      }
    case .scalar where try resolve(target).kind == .null: values = []
    case .mapping where !isMapping(target, "a list"): break
    default: noteWrongType(target, "a list")
    }
  }

  /// Returns nil for a null and for a node that is not a mapping.
  private mutating func readAttribute(
    _ node: Int, named name: [UInt8]
  ) throws(YAMLError) -> RegistryDocument.Attribute? {
    var attribute = RegistryDocument.Attribute(name: name)
    let isRead = try readFields(node, "an attribute") { decoder, field, value throws(YAMLError) in
      switch field {
      case "type": try decoder.readString(value, into: &attribute.type)
      case "sensitivity": try decoder.readString(value, into: &attribute.sensitivity)
      case "cardinality": try decoder.readString(value, into: &attribute.cardinality)
      case "values": try decoder.readStrings(value, into: &attribute.values)
      case "brief": try decoder.readString(value, into: &attribute.brief)
      default: return false
      }
      return true
    }
    return isRead ? attribute : nil
  }

  private mutating func readRegistry(_ node: Int) throws(YAMLError) -> Registry {
    var registry = Registry()
    _ = try readFields(node, "a registry") { decoder, field, value throws(YAMLError) in
      switch field {
      case "schema": try decoder.readString(value, into: &registry.schema)
      case "namespace": try decoder.readString(value, into: &registry.namespace)
      case "attributes": try decoder.readAttributes(value, into: &registry.attributes)
      default: return false
      }
      return true
    }
    return registry
  }

  /// Reads a mapping with fixed keys. `read` reads the value of one, or returns false for a name that is
  /// not a key. Returns false for a null and for a node that is not a mapping.
  private mutating func readFields(
    _ node: Int, _ expected: String, _ read: (inout RegistryDecoder, String, Int) throws(YAMLError) -> Bool
  ) throws(YAMLError) -> Bool {
    let target = try open(node)
    defer { close(node) }
    if nodes[target].kind == .scalar, try resolve(target).kind == .null { return false }
    guard isMapping(target, expected) else { return false }
    var done: Set<String> = []
    try readPairs(of: target, expected) { decoder, pair throws(YAMLError) in
      // A name with bytes that are not text is no key.
      let field = text(pair.name)
      if done.contains(field) {
        // Two keys can have one name through an alias.
        decoder.note(.type, "key \(field) is set twice", pair.key)
      } else if try read(&decoder, field, pair.value) {
        done.insert(field)
      } else {
        decoder.note(.unknownKey, "key \(goQuote(pair.name)) is not one of \(expected)", pair.key)
        if field.contains("already defined") { decoder.note(.duplicateKey, "unknown key \(field)", pair.key) }
      }
    }
    return true
  }

  private mutating func readAttributes(
    _ node: Int, into attributes: inout [[UInt8]: RegistryDocument.Attribute]?
  ) throws(YAMLError) {
    let target = try open(node)
    defer { close(node) }
    if nodes[target].kind == .scalar, try resolve(target).kind == .null {
      attributes = nil
      return
    }
    guard isMapping(target, "a map of attributes") else { return }
    // Only a merge of the whole registry reads into attributes that are already there.
    let isNew = attributes == nil
    var map = attributes ?? [:]
    try readPairs(of: target, "a map of attributes") { decoder, pair throws(YAMLError) in
      if let attribute = try decoder.readAttribute(pair.value, named: pair.name) {
        map[pair.name] = attribute
      } else if decoder.isNull(pair.value), isNew && !pair.isMerged || map[pair.name] == nil {
        // A null still declares the attribute.
        map[pair.name] = RegistryDocument.Attribute(name: pair.name)
      }
    }
    attributes = map
  }

  // MARK: Mappings

  private struct Pair {
    let name: [UInt8]
    let key: Int
    let value: Int
    /// Whether it comes from another mapping.
    let isMerged: Bool
  }

  /// Calls `read` with each pair of a mapping, and of each mapping its `<<` key merges in. A merged pair
  /// is left out when its name is already set.
  ///
  /// Merges can nest as deep as the file does, so they wait in a list and not on the stack.
  private mutating func readPairs(
    of mapping: Int, _ expected: String,
    _ read: (inout RegistryDecoder, Pair) throws(YAMLError) -> Void
  ) throws(YAMLError) {
    enum Step {
      case merge(Int)
      case close(Int)
    }
    var steps: [Step] = []
    // nil until the first merge, because a mapping's own pairs are never left out.
    var names: Set<[UInt8]>?
    var current: Int? = mapping
    repeat {
      if let mapping = current {
        var source: Int?
        for (key, value) in pairs(of: mapping) {
          if isMerge(key) {
            source = value
          } else if let name = try readString(key), names?.insert(name).inserted ?? true {
            try read(&self, Pair(name: name, key: key, value: value, isMerged: names != nil))
          }
        }
        if let source {
          if names == nil { names = try stringKeys(of: mapping) }
          let sources = nodes[source].kind == .sequence ? nodes[source].children : [source]
          steps += sources.reversed().map(Step.merge)
        }
        current = nil
      }
      switch steps.popLast() {
      case .merge(let source):
        guard nodes[nodes[source].target ?? source].kind == .mapping else {
          throw failure("map merge requires map or sequence of maps as the value", source)
        }
        let target = try open(source)
        steps.append(.close(source))
        if isMapping(target, expected) { current = target }
      case .close(let source): close(source)
      case nil: return
      }
    } while true
  }

  private func isMerge(_ key: Int) -> Bool {
    nodes[key].kind == .scalar && nodes[key].tag == YAMLTag.merge && nodes[key].text.elementsEqual("<<".utf8)
  }

  /// The keys of a mapping that Go reads as strings. Only those stop a merge from setting a key again.
  private mutating func stringKeys(of node: Int) throws(YAMLError) -> Set<[UInt8]> {
    var names: Set<[UInt8]> = []
    for (key, _) in pairs(of: node) {
      let target = try open(key)
      defer { close(key) }
      // Go stops on a key that is a list or a map.
      guard nodes[target].kind == .scalar else { throw failure("invalid map key", key) }
      let scalar = try resolve(target)
      if scalar.kind == .string { names.insert(scalar.text) }
    }
    return names
  }
}

/// Decodes standard base64 as Go does: it ignores line breaks, needs the padding, and does not check the
/// bits that the padding leaves unused. Foundation accepts text that Go refuses.
func decodeBase64(_ text: [UInt8]) -> [UInt8]? {
  var digits = text.filter { $0 != 0x0A && $0 != 0x0D }
  guard digits.count.isMultiple(of: 4) else { return nil }
  for _ in 0..<2 where digits.last == UInt8(ascii: "=") { digits.removeLast() }

  var out: [UInt8] = []
  var bits: UInt32 = 0
  for (index, digit) in digits.enumerated() {
    let value: UInt8
    switch digit {
    case UInt8(ascii: "A")...UInt8(ascii: "Z"): value = digit - UInt8(ascii: "A")
    case UInt8(ascii: "a")...UInt8(ascii: "z"): value = digit - UInt8(ascii: "a") + 26
    case UInt8(ascii: "0")...UInt8(ascii: "9"): value = digit - UInt8(ascii: "0") + 52
    case UInt8(ascii: "+"): value = 62
    case UInt8(ascii: "/"): value = 63
    default: return nil
    }
    bits = bits << 6 | UInt32(value)
    // Each digit after the first in a group of four completes a byte.
    let position = index % 4
    if position > 0 { out.append(UInt8(truncatingIfNeeded: bits >> UInt32(6 - 2 * position))) }
  }
  return out
}
