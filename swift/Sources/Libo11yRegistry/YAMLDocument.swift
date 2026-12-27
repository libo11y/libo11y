/// The nodes of a YAML stream, built from the parser's events as gopkg.in/yaml.v3 builds them (decode.go).
///
/// Nodes refer to each other by index, because an alias can make a cycle and a deep tree of objects would
/// overflow the stack when it is freed.
struct YAMLDocument {
  struct Node {
    enum Kind { case scalar, sequence, mapping, alias }

    let kind: Kind
    /// A scalar without a tag of its own has the tag its text resolves to. An alias has none.
    var tag: [UInt8]
    var style = YAMLScalarStyle.plain
    /// A scalar's text, or the name of an alias.
    var text: [UInt8] = []
    /// The items of a sequence, or a mapping's keys and values in turn.
    var children: [Int] = []
    /// The node an alias stands for.
    var target: Int?
    let line: Int

    /// Whether the tag or the quotes make this scalar a string.
    var isMarkedString: Bool { kind == .scalar && tag == YAMLTag.string }
  }

  private(set) var nodes: [Node] = []
  private var parser: YAMLParser
  /// These last from one document to the next, as in yaml.v3.
  private var anchors: [[UInt8]: Int] = [:]

  /// `source` is what `decodeYAMLText` returned.
  init(_ source: [UInt8]) {
    parser = YAMLParser(source)
  }

  /// Reads the next document and returns its root, or nil at the end of the stream.
  mutating func next() throws(YAMLError) -> Int? {
    var event = try parser.next()
    if event.kind == .streamStart { event = try parser.next() }
    guard event.kind == .documentStart else { return nil }
    let root = nodes.count
    // The collections that are still open, innermost last.
    var open: [Int] = []
    while true {
      event = try parser.next()
      let node: Int
      switch event.kind {
      case .documentEnd, .documentStart, .streamStart, .streamEnd: return root
      case .sequenceEnd, .mappingEnd:
        _ = open.popLast()
        continue
      case .alias:
        guard let target = anchors[event.anchor] else {
          throw YAMLError(reason: "unknown anchor '\(text(event.anchor))' referenced", line: event.start.line)
        }
        node = add(Node(kind: .alias, tag: [], text: event.anchor, target: target, line: event.start.line))
      case .scalar: node = add(scalar(event))
      case .sequenceStart: node = add(collection(.sequence, YAMLTag.sequence, event))
      case .mappingStart: node = add(collection(.mapping, YAMLTag.mapping, event))
      }
      if event.kind != .alias, !event.anchor.isEmpty { anchors[event.anchor] = node }
      if let parent = open.last { nodes[parent].children.append(node) }
      if event.kind == .sequenceStart || event.kind == .mappingStart { open.append(node) }
    }
  }

  private mutating func add(_ node: Node) -> Int {
    nodes.append(node)
    return nodes.count - 1
  }

  private func hasTag(_ event: YAMLEvent) -> Bool { !event.tag.isEmpty && event.tag != YAMLTag.none }

  private func collection(_ kind: Node.Kind, _ tag: [UInt8], _ event: YAMLEvent) -> Node {
    Node(kind: kind, tag: hasTag(event) ? YAMLTag.short(event.tag) : tag, line: event.start.line)
  }

  private func scalar(_ event: YAMLEvent) -> Node {
    let tag: [UInt8]
    if hasTag(event) {
      tag = YAMLTag.short(event.tag)
    } else if event.style != .plain {
      tag = YAMLTag.string
    } else if event.text.elementsEqual("<<".utf8) {
      tag = YAMLTag.merge
    } else {
      // Text without a tag always resolves.
      tag = resolveYAML(tag: [], event.text)?.tag ?? YAMLTag.string
    }
    return Node(kind: .scalar, tag: tag, style: event.style, text: event.text, line: event.start.line)
  }
}

/// `bytes` for a message.
func text(_ bytes: [UInt8]) -> String { String(decoding: bytes, as: UTF8.self) }
