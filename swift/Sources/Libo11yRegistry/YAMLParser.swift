// The YAML parser of the application registry reader: it turns the scanner's tokens into events.
//
// It follows the state machine of libyaml as gopkg.in/yaml.v3 ports it (parserc.go), so it accepts the
// streams Go accepts, which are YAML 1.1. That code is covered by this notice:
//
//   Copyright (c) 2006-2010 Kirill Simonov
//   Copyright (c) 2006-2011 Kirill Simonov
//
//   Permission is hereby granted, free of charge, to any person obtaining a
//   copy of this software and associated documentation files (the
//   "Software"), to deal in the Software without restriction, including
//   without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to
//   permit persons to whom the Software is furnished to do so, subject to
//   the following conditions:
//
//   The above copyright notice and this permission notice shall be included
//   in all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
//   OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
//   MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
//   IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
//   CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
//   TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
//   SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

struct YAMLEvent {
  enum Kind {
    case streamStart, streamEnd, documentStart, documentEnd
    case alias, scalar, sequenceStart, sequenceEnd, mappingStart, mappingEnd
  }

  let kind: Kind
  let start: YAMLMark
  /// The name of an alias, or the anchor a node has.
  var anchor: [UInt8] = []
  /// A node's full tag, empty when it has none.
  var tag: [UInt8] = []
  var text: [UInt8] = []
  var style = YAMLScalarStyle.plain
}

struct YAMLParser {
  private enum State {
    case streamStart, implicitDocumentStart, documentStart, documentContent, documentEnd
    case blockNode, flowNode
    case blockSequenceFirstEntry, blockSequenceEntry, indentlessSequenceEntry
    case blockMappingFirstKey, blockMappingKey, blockMappingValue
    case flowSequenceFirstEntry, flowSequenceEntry
    case flowPairKey, flowPairValue, flowPairEnd
    case flowMappingFirstKey, flowMappingKey, flowMappingValue, flowMappingEmptyValue
    case end
  }

  private var scanner: YAMLScanner
  private var state = State.streamStart
  /// The states to return to once the current node is read.
  private var states: [State] = []
  private var tagPrefixes: [[UInt8]: [UInt8]] = [:]
  private var prefixRoom = maximumExpansion

  /// `source` is what `decodeYAMLText` returned.
  init(_ source: [UInt8]) {
    scanner = YAMLScanner(source)
  }

  /// The next event. After the end of the stream it stays the end.
  mutating func next() throws(YAMLError) -> YAMLEvent {
    switch state {
    case .streamStart:
      let token = try scanner.peek()
      state = .implicitDocumentStart
      scanner.skipToken()
      return YAMLEvent(kind: .streamStart, start: token.start)
    case .implicitDocumentStart: return try parseDocumentStart(implicit: true)
    case .documentStart: return try parseDocumentStart(implicit: false)
    case .documentContent: return try parseDocumentContent()
    case .documentEnd: return try parseDocumentEnd()
    case .blockNode: return try parseNode(block: true)
    case .flowNode: return try parseNode()
    case .blockSequenceFirstEntry: return try parseBlockSequenceEntry(first: true)
    case .blockSequenceEntry: return try parseBlockSequenceEntry(first: false)
    case .indentlessSequenceEntry: return try parseIndentlessSequenceEntry()
    case .blockMappingFirstKey: return try parseBlockMappingKey(first: true)
    case .blockMappingKey: return try parseBlockMappingKey(first: false)
    case .blockMappingValue: return try parseBlockMappingValue()
    case .flowSequenceFirstEntry: return try parseFlowSequenceEntry(first: true)
    case .flowSequenceEntry: return try parseFlowSequenceEntry(first: false)
    case .flowPairKey: return try parseFlowPairKey()
    case .flowPairValue: return try parseFlowPairValue()
    case .flowPairEnd:
      state = .flowSequenceEntry
      return YAMLEvent(kind: .mappingEnd, start: try scanner.peek().start)
    case .flowMappingFirstKey: return try parseFlowMappingKey(first: true)
    case .flowMappingKey: return try parseFlowMappingKey(first: false)
    case .flowMappingValue: return try parseFlowMappingValue()
    case .flowMappingEmptyValue:
      state = .flowMappingKey
      return emptyScalar(try scanner.peek())
    case .end: return YAMLEvent(kind: .streamEnd, start: scanner.mark)
    }
  }

  private func failure(_ reason: String, at token: YAMLToken) -> YAMLError {
    YAMLError(reason: reason, line: token.start.line)
  }

  private func emptyScalar(_ token: YAMLToken) -> YAMLEvent {
    YAMLEvent(kind: .scalar, start: token.start)
  }

  private mutating func popState() {
    state = states.popLast() ?? .end
  }

  /// Moves past the current token and returns the one after it.
  private mutating func advance() throws(YAMLError) -> YAMLToken {
    scanner.skipToken()
    return try scanner.peek()
  }

  /// Ends a collection at `token` and returns to the state before it.
  private mutating func endCollection(_ kind: YAMLEvent.Kind, at token: YAMLToken) -> YAMLEvent {
    popState()
    scanner.skipToken()
    return YAMLEvent(kind: kind, start: token.start)
  }

  // MARK: Documents

  private mutating func parseDocumentStart(implicit: Bool) throws(YAMLError) -> YAMLEvent {
    var token = try scanner.peek()
    if !implicit {
      while token.kind == .documentEnd { token = try advance() }
    }
    switch token.kind {
    case .streamEnd:
      state = .end
      scanner.skipToken()
      return YAMLEvent(kind: .streamEnd, start: token.start)
    case .versionDirective, .tagDirective, .documentStart: break
    case _ where implicit:
      try parseDirectives()
      states.append(.documentEnd)
      state = .blockNode
      return YAMLEvent(kind: .documentStart, start: token.start)
    default: break
    }
    let start = token.start
    try parseDirectives()
    token = try scanner.peek()
    guard token.kind == .documentStart else { throw failure("did not find expected <document start>", at: token) }
    states.append(.documentEnd)
    state = .documentContent
    scanner.skipToken()
    return YAMLEvent(kind: .documentStart, start: start)
  }

  private mutating func parseDocumentContent() throws(YAMLError) -> YAMLEvent {
    let token = try scanner.peek()
    switch token.kind {
    case .versionDirective, .tagDirective, .documentStart, .documentEnd, .streamEnd:
      popState()
      return emptyScalar(token)
    default: return try parseNode(block: true)
    }
  }

  private mutating func parseDocumentEnd() throws(YAMLError) -> YAMLEvent {
    let token = try scanner.peek()
    if token.kind == .documentEnd { scanner.skipToken() }
    tagPrefixes = [:]
    state = .documentStart
    return YAMLEvent(kind: .documentEnd, start: token.start)
  }

  private mutating func parseDirectives() throws(YAMLError) {
    var hasVersion = false
    var token = try scanner.peek()
    while true {
      if token.kind == .versionDirective {
        if hasVersion { throw failure("found duplicate %YAML directive", at: token) }
        guard token.isVersion11 else { throw failure("found incompatible YAML document", at: token) }
        hasVersion = true
      } else if token.kind == .tagDirective {
        guard tagPrefixes.updateValue(token.suffix, forKey: token.text) == nil else {
          throw failure("found duplicate %TAG directive", at: token)
        }
      } else {
        break
      }
      token = try advance()
    }
    let defaults = ["!": "!", "!!": "tag:yaml.org,2002:"].map { (Array($0.utf8), Array($1.utf8)) }
    tagPrefixes.merge(defaults) { declared, _ in declared }
  }

  // MARK: Nodes

  private mutating func parseNode(
    block: Bool = false, indentlessSequence: Bool = false
  ) throws(YAMLError) -> YAMLEvent {
    var token = try scanner.peek()
    let start = token.start
    if token.kind == .alias {
      popState()
      scanner.skipToken()
      return YAMLEvent(kind: .alias, start: start, anchor: token.text)
    }

    // An anchor and a tag, in either order.
    var anchor: [UInt8]?
    var tagToken: YAMLToken?
    while true {
      if token.kind == .anchor, anchor == nil {
        anchor = token.text
      } else if token.kind == .tag, tagToken == nil {
        tagToken = token
      } else {
        break
      }
      token = try advance()
    }
    var tag = tagToken?.suffix ?? []
    if let tagToken, !tagToken.text.isEmpty {
      guard let prefix = tagPrefixes[tagToken.text], !(prefix.isEmpty && tag.isEmpty) else {
        throw failure("found undefined tag handle", at: tagToken)
      }
      prefixRoom -= max(prefix.count - tagToken.text.count, 0)
      if prefixRoom < 0 { throw failure("tag prefixes make the document too long", at: tagToken) }
      tag = prefix + tag
    }

    var event = YAMLEvent(kind: .scalar, start: start, anchor: anchor ?? [], tag: tag)
    func collection(_ kind: YAMLEvent.Kind) -> YAMLEvent {
      YAMLEvent(kind: kind, start: start, anchor: event.anchor, tag: tag)
    }
    switch token.kind {
    case .blockEntry where indentlessSequence:
      state = .indentlessSequenceEntry
      return collection(.sequenceStart)
    case .scalar:
      event.text = token.text
      event.style = token.style
      popState()
      scanner.skipToken()
      return event
    case .flowSequenceStart:
      state = .flowSequenceFirstEntry
      return collection(.sequenceStart)
    case .flowMappingStart:
      state = .flowMappingFirstKey
      return collection(.mappingStart)
    case .blockSequenceStart where block:
      state = .blockSequenceFirstEntry
      return collection(.sequenceStart)
    case .blockMappingStart where block:
      state = .blockMappingFirstKey
      return collection(.mappingStart)
    default:
      // An anchor or a tag with nothing after it is an empty scalar.
      guard anchor != nil || !tag.isEmpty else { throw failure("did not find expected node content", at: token) }
      popState()
      return event
    }
  }

  // MARK: Block collections

  private mutating func parseBlockSequenceEntry(first: Bool) throws(YAMLError) -> YAMLEvent {
    if first { scanner.skipToken() }
    let token = try scanner.peek()
    if token.kind == .blockEnd { return endCollection(.sequenceEnd, at: token) }
    guard token.kind == .blockEntry else { throw failure("did not find expected '-' indicator", at: token) }
    let next = try advance()
    if next.kind == .blockEntry || next.kind == .blockEnd {
      state = .blockSequenceEntry
      return emptyScalar(token)
    }
    states.append(.blockSequenceEntry)
    return try parseNode(block: true)
  }

  /// Reads an entry of a sequence whose '-' are no deeper than the key that holds it.
  private mutating func parseIndentlessSequenceEntry() throws(YAMLError) -> YAMLEvent {
    let token = try scanner.peek()
    guard token.kind == .blockEntry else {
      popState()
      return YAMLEvent(kind: .sequenceEnd, start: token.start)
    }
    switch try advance().kind {
    case .blockEntry, .key, .value, .blockEnd:
      state = .indentlessSequenceEntry
      return emptyScalar(token)
    default:
      states.append(.indentlessSequenceEntry)
      return try parseNode(block: true)
    }
  }

  private mutating func parseBlockMappingKey(first: Bool) throws(YAMLError) -> YAMLEvent {
    if first { scanner.skipToken() }
    let token = try scanner.peek()
    if token.kind == .blockEnd { return endCollection(.mappingEnd, at: token) }
    guard token.kind == .key else { throw failure("did not find expected key", at: token) }
    return try parseBlockMappingNode(after: token, then: .blockMappingValue)
  }

  private mutating func parseBlockMappingValue() throws(YAMLError) -> YAMLEvent {
    let token = try scanner.peek()
    guard token.kind == .value else {
      state = .blockMappingKey
      return emptyScalar(token)
    }
    return try parseBlockMappingNode(after: token, then: .blockMappingKey)
  }

  private mutating func parseBlockMappingNode(
    after token: YAMLToken, then following: State
  ) throws(YAMLError) -> YAMLEvent {
    switch try advance().kind {
    case .key, .value, .blockEnd:
      state = following
      return emptyScalar(token)
    default:
      states.append(following)
      return try parseNode(block: true, indentlessSequence: true)
    }
  }

  // MARK: Flow collections

  private mutating func parseFlowSequenceEntry(first: Bool) throws(YAMLError) -> YAMLEvent {
    if first { scanner.skipToken() }
    var token = try scanner.peek()
    if token.kind != .flowSequenceEnd, !first {
      guard token.kind == .flowEntry else { throw failure("did not find expected ',' or ']'", at: token) }
      token = try advance()
    }
    switch token.kind {
    case .flowSequenceEnd: return endCollection(.sequenceEnd, at: token)
    case .key:
      // One pair, as in [a: b], is a mapping with one entry.
      state = .flowPairKey
      scanner.skipToken()
      return YAMLEvent(kind: .mappingStart, start: token.start)
    default:
      states.append(.flowSequenceEntry)
      return try parseNode()
    }
  }

  private mutating func parseFlowPairKey() throws(YAMLError) -> YAMLEvent {
    let token = try scanner.peek()
    switch token.kind {
    case .value, .flowEntry, .flowSequenceEnd:
      scanner.skipToken()
      state = .flowPairValue
      return emptyScalar(token)
    default:
      states.append(.flowPairValue)
      return try parseNode()
    }
  }

  private mutating func parseFlowPairValue() throws(YAMLError) -> YAMLEvent {
    try parseFlowValue(closing: .flowSequenceEnd, then: .flowPairEnd)
  }

  private mutating func parseFlowMappingKey(first: Bool) throws(YAMLError) -> YAMLEvent {
    if first { scanner.skipToken() }
    var token = try scanner.peek()
    if token.kind != .flowMappingEnd, !first {
      guard token.kind == .flowEntry else { throw failure("did not find expected ',' or '}'", at: token) }
      token = try advance()
    }
    switch token.kind {
    case .flowMappingEnd: return endCollection(.mappingEnd, at: token)
    case .key:
      token = try advance()
      if [.value, .flowEntry, .flowMappingEnd].contains(token.kind) {
        state = .flowMappingValue
        return emptyScalar(token)
      }
      states.append(.flowMappingValue)
      return try parseNode()
    default:
      states.append(.flowMappingEmptyValue)
      return try parseNode()
    }
  }

  private mutating func parseFlowMappingValue() throws(YAMLError) -> YAMLEvent {
    try parseFlowValue(closing: .flowMappingEnd, then: .flowMappingKey)
  }

  private mutating func parseFlowValue(
    closing: YAMLToken.Kind, then following: State
  ) throws(YAMLError) -> YAMLEvent {
    var token = try scanner.peek()
    if token.kind == .value {
      token = try advance()
      if token.kind != .flowEntry, token.kind != closing {
        states.append(following)
        return try parseNode()
      }
    }
    state = following
    return emptyScalar(token)
  }
}
