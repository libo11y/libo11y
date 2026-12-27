// The YAML scanner of the application registry reader: it turns UTF-8 text into tokens.
//
// It follows the structure of libyaml's scanner as gopkg.in/yaml.v3 ports it (scannerc.go), with
// yaml.v3's own changes: tabs are skipped after a key's ':', a '#' right after a token starts a comment,
// comment lines that follow a comment are skipped together, and a stale key is only checked when the
// parser needs the next token. That code is covered by this notice:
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

/// A place in the text. `index` and `column` count characters, and `line` counts from 0.
struct YAMLMark {
  var index = 0
  var line = 0
  var column = 0
}

enum YAMLScalarStyle {
  case plain, singleQuoted, doubleQuoted, literal, folded
}

struct YAMLToken {
  enum Kind {
    case streamStart, streamEnd, versionDirective, tagDirective, documentStart, documentEnd
    case blockSequenceStart, blockMappingStart, blockEnd
    case flowSequenceStart, flowSequenceEnd, flowMappingStart, flowMappingEnd
    case blockEntry, flowEntry, key, value, alias, anchor, tag, scalar
  }

  let kind: Kind
  let start: YAMLMark
  /// A scalar's text, the name of an anchor or an alias, or the handle of a tag.
  var text: [UInt8] = []
  /// The rest of a tag, or the prefix a %TAG directive gives its handle.
  var suffix: [UInt8] = []
  var style = YAMLScalarStyle.plain
  /// Whether a %YAML directive names version 1.1, the only one yaml.v3 reads.
  var isVersion11 = false
}

struct YAMLScanner {
  /// Text before a ':' that turns out to be a key.
  private struct SimpleKey {
    var possible = false
    var required = false
    var tokenNumber = 0
    var mark = YAMLMark()
  }

  /// yaml.v3's limit for nested flow collections, and for nested blocks.
  private static let maximumNesting = 10_000

  private let source: [UInt8]
  private var position = 0
  private(set) var mark = YAMLMark()
  /// The line breaks since the last character that is not a blank.
  private var newlines = 0
  private var tokens: [YAMLToken] = []
  private var firstToken = 0
  private var tokensParsed = 0
  private var tokenAvailable = false
  private var started = false
  private var indent = -1
  private var indents: [Int] = []
  private var simpleKeyAllowed = false
  /// One for each open flow collection, and one for the block around them.
  private var simpleKeys: [SimpleKey] = []
  /// The index in `simpleKeys` of the key that starts at a token.
  private var simpleKeysByToken: [Int: Int] = [:]
  private var flowLevel = 0

  /// `source` is what `decodeYAMLText` returned.
  init(_ source: [UInt8]) {
    self.source = source
  }

  /// The next token, which stays the next one until `skipToken`.
  mutating func peek() throws(YAMLError) -> YAMLToken {
    if !tokenAvailable { try fetchMoreTokens() }
    return tokens[firstToken]
  }

  mutating func skipToken() {
    tokenAvailable = false
    tokensParsed += 1
    firstToken += 1
  }

  private func failure(_ reason: String, at mark: YAMLMark) -> YAMLError {
    YAMLError(reason: reason, line: mark.line)
  }

  // MARK: Characters

  /// The byte `offset` places ahead. Past the end it is 0, which the text itself never holds.
  private func byte(_ offset: Int = 0) -> UInt8 {
    position + offset < source.count ? source[position + offset] : 0
  }

  private func at(_ character: Unicode.Scalar, _ offset: Int = 0) -> Bool {
    byte(offset) == UInt8(ascii: character)
  }

  private func atEnd(_ offset: Int = 0) -> Bool { position + offset >= source.count }

  private func atBlank(_ offset: Int = 0) -> Bool { at(" ", offset) || at("\t", offset) }

  private func atBreak(_ offset: Int = 0) -> Bool {
    switch byte(offset) {
    case 0x0A, 0x0D: true
    case 0xC2: byte(offset + 1) == 0x85
    case 0xE2: byte(offset + 1) == 0x80 && (byte(offset + 2) == 0xA8 || byte(offset + 2) == 0xA9)
    default: false
    }
  }

  private func atBreakOrEnd(_ offset: Int = 0) -> Bool { atBreak(offset) || atEnd(offset) }

  private func atBlankOrEnd(_ offset: Int = 0) -> Bool { atBlank(offset) || atBreakOrEnd(offset) }

  private func atWord(_ offset: Int = 0) -> Bool {
    switch byte(offset) {
    case UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
      UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "_"), UInt8(ascii: "-"):
      true
    default: false
    }
  }

  private func atAny(_ characters: StaticString) -> Bool {
    let current = byte()
    return current != 0
      && characters.withUTF8Buffer { $0.contains(current) }
  }

  private func digit(_ offset: Int = 0) -> Int? {
    let value = Int(byte(offset)) - Int(UInt8(ascii: "0"))
    return (0...9).contains(value) ? value : nil
  }

  private func hexDigit(_ offset: Int) -> UInt32? {
    switch byte(offset) {
    case let digit where (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(digit):
      UInt32(digit - UInt8(ascii: "0"))
    case let digit where (UInt8(ascii: "a")...UInt8(ascii: "f")).contains(digit):
      UInt32(digit - UInt8(ascii: "a")) + 10
    case let digit where (UInt8(ascii: "A")...UInt8(ascii: "F")).contains(digit):
      UInt32(digit - UInt8(ascii: "A")) + 10
    default: nil
    }
  }

  /// The length of the character at the current place.
  private var width: Int {
    switch byte() {
    case 0..<0x80: 1
    case 0xC0..<0xE0: 2
    case 0xE0..<0xF0: 3
    default: 4
    }
  }

  // MARK: Movement

  private mutating func skip(_ count: Int = 1) {
    for _ in 0..<count {
      if !atBlank() { newlines = 0 }
      position = min(position + width, source.count)
      mark.index += 1
      mark.column += 1
    }
  }

  private mutating func skipLine() {
    var unused: [UInt8] = []
    readLine(into: &unused)
  }

  /// Adds the current character to `out` and moves past it.
  private mutating func read(into out: inout [UInt8]) {
    out += source[position..<min(position + width, source.count)]
    skip()
  }

  /// Adds the current line break to `out` and moves past it. CR LF, CR, LF and NEL become LF, and LS and
  /// PS stay as they are.
  private mutating func readLine(into out: inout [UInt8]) {
    guard atBreak() else { return }
    if at("\r"), at("\n", 1) {
      out.append(0x0A)
      position += 2
      mark.index += 1
    } else if byte() == 0xE2 {
      out += source[position..<(position + 3)]
      position += 3
    } else {
      out.append(0x0A)
      position += width
    }
    mark.index += 1
    mark.column = 0
    mark.line += 1
    newlines += 1
  }

  // MARK: The token queue

  private var nextTokenNumber: Int { tokensParsed + tokens.count - firstToken }

  /// Queues a token, at the place of token `number` when given. yaml.v3 appends a token whose number the
  /// parser has passed, which a key can have once its flow collection is closed.
  private mutating func insert(_ token: YAMLToken, at number: Int? = nil) {
    // Dropping the parsed tokens once they fill half the queue keeps a long file from keeping them all.
    if firstToken > 0, firstToken * 2 >= tokens.count {
      tokens.removeFirst(firstToken)
      firstToken = 0
    }
    if let number, number >= tokensParsed {
      tokens.insert(token, at: min(firstToken + number - tokensParsed, tokens.count))
    } else {
      tokens.append(token)
    }
  }

  private mutating func fetchMoreTokens() throws(YAMLError) {
    while true {
      // yaml.v3 looks two tokens ahead, and further while the next token may still be a key.
      if firstToken + 2 < tokens.count {
        guard let index = simpleKeysByToken[tokensParsed], index < simpleKeys.count, try isValidKey(index) else {
          break
        }
      }
      try fetchNextToken()
    }
    tokenAvailable = true
  }

  private mutating func fetchNextToken() throws(YAMLError) {
    guard started else {
      started = true
      simpleKeys.append(SimpleKey())
      simpleKeyAllowed = true
      return insert(YAMLToken(kind: .streamStart, start: mark))
    }
    scanToNextToken()
    unrollIndent(to: mark.column)

    if atEnd() { return try fetchStreamEnd() }
    if mark.column == 0, at("%") {
      try startOver()
      return insert(try scanDirective())
    }
    if atDocumentIndicator() {
      let kind: YAMLToken.Kind = at("-") ? .documentStart : .documentEnd
      try startOver()
      return insertIndicator(kind, width: 3)
    }
    try fetchContentToken()
    // yaml.v3 reads a comment after a token on its line, even without a blank before the '#', except
    // after the '-' of a block sequence.
    if tokens.last?.kind != .blockEntry { scanLineComment() }
  }

  private func atDocumentIndicator() -> Bool {
    mark.column == 0 && (at("-") && at("-", 1) && at("-", 2) || at(".") && at(".", 1) && at(".", 2))
      && atBlankOrEnd(3)
  }

  private mutating func fetchContentToken() throws(YAMLError) {
    let inFlow = flowLevel > 0
    if at("[") { return try fetchFlowStart(.flowSequenceStart) }
    if at("{") { return try fetchFlowStart(.flowMappingStart) }
    if at("]") { return try fetchFlowEnd(.flowSequenceEnd) }
    if at("}") { return try fetchFlowEnd(.flowMappingEnd) }
    if at(",") {
      try removeSimpleKey()
      simpleKeyAllowed = true
      return insertIndicator(.flowEntry)
    }
    if at("-"), atBlankOrEnd(1) { return try fetchBlockEntry() }
    if at("?"), inFlow || atBlankOrEnd(1) { return try fetchKey() }
    if at(":"), inFlow || atBlankOrEnd(1) { return try fetchValue() }
    if at("*") || at("&") || at("!") || at("'") || at("\"") {
      try saveSimpleKey()
      simpleKeyAllowed = false
      if at("*") { return insert(try scanAnchor(.alias)) }
      if at("&") { return insert(try scanAnchor(.anchor)) }
      if at("!") { return insert(try scanTag()) }
      return insert(try scanQuotedScalar(single: at("'")))
    }
    if at("|") || at(">"), !inFlow {
      try removeSimpleKey()
      simpleKeyAllowed = true
      return insert(try scanBlockScalar(literal: at("|")))
    }
    let startsPlain =
      !(atBlankOrEnd() || atAny("-?:,[]{}#&*!|>'\"%@`")) || at("-") && !atBlank(1)
      || !inFlow && (at("?") || at(":")) && !atBlankOrEnd(1)
    guard startsPlain else { throw failure("found character that cannot start any token", at: mark) }
    try saveSimpleKey()
    simpleKeyAllowed = false
    insert(try scanPlainScalar())
  }

  // MARK: Keys

  private mutating func isValidKey(_ index: Int) throws(YAMLError) -> Bool {
    let key = simpleKeys[index]
    guard key.possible else { return false }
    if key.mark.line < mark.line || key.mark.index + 1024 < mark.index {
      if key.required { throw failure("could not find expected ':'", at: key.mark) }
      simpleKeys[index].possible = false
      return false
    }
    return true
  }

  private mutating func saveSimpleKey() throws(YAMLError) {
    guard simpleKeyAllowed else { return }
    let key = SimpleKey(
      possible: true, required: flowLevel == 0 && indent == mark.column, tokenNumber: nextTokenNumber, mark: mark)
    try removeSimpleKey()
    simpleKeys[simpleKeys.count - 1] = key
    simpleKeysByToken[key.tokenNumber] = simpleKeys.count - 1
  }

  private mutating func removeSimpleKey() throws(YAMLError) {
    let last = simpleKeys.count - 1
    let key = simpleKeys[last]
    guard key.possible else { return }
    if key.required { throw failure("could not find expected ':'", at: key.mark) }
    simpleKeys[last].possible = false
    simpleKeysByToken[key.tokenNumber] = nil
  }

  // MARK: Indentation

  private mutating func rollIndent(
    to column: Int, _ kind: YAMLToken.Kind, at mark: YAMLMark, token number: Int? = nil
  ) throws(YAMLError) {
    guard flowLevel == 0, indent < column else { return }
    indents.append(indent)
    indent = column
    if indents.count > Self.maximumNesting { throw failure("exceeded max depth of 10000", at: mark) }
    insert(YAMLToken(kind: kind, start: mark), at: number)
  }

  private mutating func unrollIndent(to column: Int) {
    guard flowLevel == 0 else { return }
    while indent > column {
      insert(YAMLToken(kind: .blockEnd, start: mark))
      indent = indents.popLast() ?? -1
    }
  }

  // MARK: Fetching

  /// Queues an indicator of `width` characters and moves past it.
  private mutating func insertIndicator(_ kind: YAMLToken.Kind, width: Int = 1) {
    let start = mark
    skip(width)
    insert(YAMLToken(kind: kind, start: start))
  }

  /// Closes every open block, before a directive or a document marker.
  private mutating func startOver() throws(YAMLError) {
    unrollIndent(to: -1)
    try removeSimpleKey()
    simpleKeyAllowed = false
  }

  private mutating func fetchStreamEnd() throws(YAMLError) {
    if mark.column != 0 {
      mark.column = 0
      mark.line += 1
    }
    try startOver()
    insert(YAMLToken(kind: .streamEnd, start: mark))
  }

  private mutating func fetchFlowStart(_ kind: YAMLToken.Kind) throws(YAMLError) {
    try saveSimpleKey()
    simpleKeys.append(SimpleKey(tokenNumber: nextTokenNumber, mark: mark))
    flowLevel += 1
    if flowLevel > Self.maximumNesting { throw failure("exceeded max depth of 10000", at: mark) }
    simpleKeyAllowed = true
    insertIndicator(kind)
  }

  private mutating func fetchFlowEnd(_ kind: YAMLToken.Kind) throws(YAMLError) {
    try removeSimpleKey()
    if flowLevel > 0 {
      flowLevel -= 1
      simpleKeysByToken[simpleKeys.removeLast().tokenNumber] = nil
    }
    simpleKeyAllowed = false
    insertIndicator(kind)
  }

  private mutating func fetchBlockEntry() throws(YAMLError) {
    if flowLevel == 0 {
      guard simpleKeyAllowed else {
        throw failure("block sequence entries are not allowed in this context", at: mark)
      }
      try rollIndent(to: mark.column, .blockSequenceStart, at: mark)
    }
    try removeSimpleKey()
    simpleKeyAllowed = true
    insertIndicator(.blockEntry)
  }

  private mutating func fetchKey() throws(YAMLError) {
    if flowLevel == 0 {
      guard simpleKeyAllowed else { throw failure("mapping keys are not allowed in this context", at: mark) }
      try rollIndent(to: mark.column, .blockMappingStart, at: mark)
    }
    try removeSimpleKey()
    simpleKeyAllowed = flowLevel == 0
    insertIndicator(.key)
  }

  private mutating func fetchValue() throws(YAMLError) {
    let last = simpleKeys.count - 1
    if try isValidKey(last) {
      // The text before the ':' was a key, so its token goes before that text.
      let key = simpleKeys[last]
      insert(YAMLToken(kind: .key, start: key.mark), at: key.tokenNumber)
      try rollIndent(to: key.mark.column, .blockMappingStart, at: key.mark, token: key.tokenNumber)
      simpleKeys[last].possible = false
      simpleKeysByToken[key.tokenNumber] = nil
      simpleKeyAllowed = false
    } else {
      if flowLevel == 0 {
        guard simpleKeyAllowed else { throw failure("mapping values are not allowed in this context", at: mark) }
        try rollIndent(to: mark.column, .blockMappingStart, at: mark)
      }
      simpleKeyAllowed = flowLevel == 0
    }
    insertIndicator(.value)
  }

  // MARK: Blanks and comments

  private mutating func scanToNextToken() {
    while true {
      // Tabs are skipped inside a flow collection and after a key's ':', but not at the start of a line
      // or after '-', '?' or ':'.
      while at(" ") || at("\t") && (flowLevel > 0 || !simpleKeyAllowed) { skip() }
      if at("#") { scanComments() }
      guard atBreak() else { return }
      skipLine()
      if flowLevel == 0 { simpleKeyAllowed = true }
    }
  }

  private mutating func skipToLineEnd() {
    while !atBreakOrEnd() { skip() }
  }

  /// Skips a comment after a token on the same line.
  private mutating func scanLineComment() {
    guard newlines == 0 else { return }
    guard let blanks = (0..<512).first(where: { !atBlank($0) }), at("#", blanks) else { return }
    skip(blanks)
    skipToLineEnd()
  }

  /// Skips the comment here and every comment line after it with only blanks and line breaks between, as
  /// yaml.v3 reads a block of comments. Those blanks can be tabs.
  private mutating func scanComments() {
    var ahead = 0
    while ahead < 512 {
      if atBlank(ahead) || atBreak(ahead) {
        ahead += 1
        continue
      }
      guard at("#", ahead) else { return }
      let target = position + ahead
      while position < target {
        if atBreak() { skipLine() } else { skip() }
      }
      skipToLineEnd()
      // yaml.v3 looks on from one byte past the start of the line break.
      ahead = 1
    }
  }

  // MARK: Directives, anchors and tags

  private mutating func scanDirective() throws(YAMLError) -> YAMLToken {
    let start = mark
    skip()
    let name = readWord()
    if name.isEmpty { throw failure("could not find expected directive name", at: start) }
    guard atBlankOrEnd() else { throw failure("found unexpected non-alphabetical character", at: start) }
    while atBlank() { skip() }

    var token: YAMLToken
    if name.elementsEqual("YAML".utf8) {
      let major = try scanVersionNumber(start)
      guard at(".") else { throw failure("did not find expected digit or '.' character", at: start) }
      skip()
      let minor = try scanVersionNumber(start)
      token = YAMLToken(kind: .versionDirective, start: start, isVersion11: major == 1 && minor == 1)
    } else if name.elementsEqual("TAG".utf8) {
      let handle = try scanTagHandle(directive: true, start)
      guard atBlank() else { throw failure("did not find expected whitespace", at: start) }
      while atBlank() { skip() }
      let prefix = try scanTagURI(after: [], start)
      guard atBlankOrEnd() else { throw failure("did not find expected whitespace or line break", at: start) }
      token = YAMLToken(kind: .tagDirective, start: start, text: handle, suffix: prefix)
    } else {
      throw failure("found unknown directive name", at: start)
    }
    try scanRestOfLine(start)
    return token
  }

  /// Reads the end of a line that may hold only a comment.
  private mutating func scanRestOfLine(_ start: YAMLMark) throws(YAMLError) {
    while atBlank() { skip() }
    if at("#") { skipToLineEnd() }
    guard atBreakOrEnd() else { throw failure("did not find expected comment or line break", at: start) }
    skipLine()
  }

  private mutating func readWord() -> [UInt8] {
    var word: [UInt8] = []
    while atWord() { read(into: &word) }
    return word
  }

  private mutating func scanVersionNumber(_ start: YAMLMark) throws(YAMLError) -> Int {
    var value = 0
    var length = 0
    while let digit = digit() {
      length += 1
      if length > 2 { throw failure("found extremely long version number", at: start) }
      value = value * 10 + digit
      skip()
    }
    if length == 0 { throw failure("did not find expected version number", at: start) }
    return value
  }

  private mutating func scanAnchor(_ kind: YAMLToken.Kind) throws(YAMLError) -> YAMLToken {
    let start = mark
    skip()
    let name = readWord()
    guard !name.isEmpty, atBlankOrEnd() || atAny("?:,]}%@`") else {
      throw failure("did not find expected alphabetic or numeric character", at: start)
    }
    return YAMLToken(kind: kind, start: start, text: name)
  }

  private mutating func scanTag() throws(YAMLError) -> YAMLToken {
    let start = mark
    var handle: [UInt8] = []
    var suffix: [UInt8]
    if at("<", 1) {
      // The whole tag, as in !<tag:yaml.org,2002:str>.
      skip(2)
      suffix = try scanTagURI(after: [], start)
      guard at(">") else { throw failure("did not find the expected '>'", at: start) }
      skip()
    } else {
      handle = try scanTagHandle(directive: false, start)
      if handle.count > 1, handle.last == UInt8(ascii: "!") {
        suffix = try scanTagURI(after: [], start)
      } else {
        // Either !suffix or a '!' alone.
        suffix = try scanTagURI(after: handle, start)
        handle = Array("!".utf8)
        if suffix.isEmpty { swap(&handle, &suffix) }
      }
    }
    guard atBlankOrEnd() else { throw failure("did not find expected whitespace or line break", at: start) }
    return YAMLToken(kind: .tag, start: start, text: handle, suffix: suffix)
  }

  private mutating func scanTagHandle(directive: Bool, _ start: YAMLMark) throws(YAMLError) -> [UInt8] {
    guard at("!") else { throw failure("did not find expected '!'", at: start) }
    var handle: [UInt8] = []
    read(into: &handle)
    handle += readWord()
    if at("!") {
      read(into: &handle)
    } else if directive, handle.count > 1 {
      throw failure("did not find expected '!'", at: start)
    }
    return handle
  }

  /// Reads the characters of a tag. `head` is the part already read, whose '!' is not in the result.
  private mutating func scanTagURI(after head: [UInt8], _ start: YAMLMark) throws(YAMLError) -> [UInt8] {
    var uri = Array(head.dropFirst())
    var isEmpty = head.isEmpty
    while atWord() || atAny(";/?:@&=+$,.!~*'()[]%") {
      if at("%") { try scanURIEscape(start, into: &uri) } else { read(into: &uri) }
      isEmpty = false
    }
    if isEmpty { throw failure("did not find expected tag URI", at: start) }
    return uri
  }

  /// Reads the %XX escapes of one character.
  private mutating func scanURIEscape(_ start: YAMLMark, into out: inout [UInt8]) throws(YAMLError) {
    var remaining: Int?
    repeat {
      guard at("%"), let high = hexDigit(1), let low = hexDigit(2) else {
        throw failure("did not find URI escaped octet", at: start)
      }
      let octet = UInt8(high << 4 | low)
      if let count = remaining {
        if octet & 0xC0 != 0x80 { throw failure("found an incorrect trailing UTF-8 octet", at: start) }
        remaining = count - 1
      } else {
        switch octet {
        case 0..<0x80: remaining = 0
        case 0xC0..<0xE0: remaining = 1
        case 0xE0..<0xF0: remaining = 2
        case 0xF0..<0xF8: remaining = 3
        default: throw failure("found an incorrect leading UTF-8 octet", at: start)
        }
      }
      out.append(octet)
      skip(3)
    } while remaining != 0
  }

  // MARK: Scalars

  private enum Chomping { case strip, clip, keep }

  private mutating func scanChomping() -> Chomping? {
    guard at("+") || at("-") else { return nil }
    let chomping: Chomping = at("+") ? .keep : .strip
    skip()
    return chomping
  }

  private mutating func scanBlockScalar(literal: Bool) throws(YAMLError) -> YAMLToken {
    let start = mark
    skip()
    // The header: how to treat the last line breaks, and the indentation, in either order.
    var chomping = scanChomping()
    var increment = 0
    if let digit = digit() {
      if digit == 0 { throw failure("found an indentation indicator equal to 0", at: start) }
      increment = digit
      skip()
      if chomping == nil { chomping = scanChomping() }
    }
    try scanRestOfLine(start)

    var blockIndent = increment > 0 ? max(indent, 0) + increment : 0
    var text: [UInt8] = []
    var lineBreak: [UInt8] = []
    var trailingBreaks: [UInt8] = []
    try scanBlockScalarBreaks(&blockIndent, &trailingBreaks, start)

    var afterBlank = false
    while mark.column == blockIndent, !atEnd() {
      // A folded scalar joins two lines with a space, unless either starts with a blank.
      if !literal, !afterBlank, !atBlank(), lineBreak.first == 0x0A {
        if trailingBreaks.isEmpty { text.append(UInt8(ascii: " ")) }
      } else {
        text += lineBreak
      }
      text += trailingBreaks
      lineBreak = []
      trailingBreaks = []
      afterBlank = atBlank()
      while !atBreakOrEnd() { read(into: &text) }
      readLine(into: &lineBreak)
      try scanBlockScalarBreaks(&blockIndent, &trailingBreaks, start)
    }
    if chomping != .strip { text += lineBreak }
    if chomping == .keep { text += trailingBreaks }
    return YAMLToken(kind: .scalar, start: start, text: text, style: literal ? .literal : .folded)
  }

  /// Reads the indentation and the empty lines before a line of a block scalar. `blockIndent` is 0 until
  /// the first line with text sets it.
  private mutating func scanBlockScalarBreaks(
    _ blockIndent: inout Int, _ breaks: inout [UInt8], _ start: YAMLMark
  ) throws(YAMLError) {
    var widest = 0
    while true {
      while blockIndent == 0 || mark.column < blockIndent, at(" ") { skip() }
      widest = max(widest, mark.column)
      if blockIndent == 0 || mark.column < blockIndent, at("\t") {
        throw failure("found a tab character where an indentation space is expected", at: start)
      }
      guard atBreak() else { break }
      readLine(into: &breaks)
    }
    if blockIndent == 0 { blockIndent = max(widest, indent + 1, 1) }
  }

  private mutating func scanQuotedScalar(single: Bool) throws(YAMLError) -> YAMLToken {
    let start = mark
    let quote: Unicode.Scalar = single ? "'" : "\""
    skip()
    var text: [UInt8] = []
    while true {
      if atDocumentIndicator() { throw failure("found unexpected document indicator", at: start) }
      if atEnd() { throw failure("found unexpected end of stream", at: start) }

      var leadingBlanks = false
      while !atBlankOrEnd() {
        if single, at("'"), at("'", 1) {
          text.append(UInt8(ascii: "'"))
          skip(2)
        } else if at(quote) {
          break
        } else if !single, at("\\"), atBreak(1) {
          skip()
          skipLine()
          leadingBlanks = true
          break
        } else if !single, at("\\") {
          try scanEscape(start, into: &text)
        } else {
          read(into: &text)
        }
      }
      if at(quote) { break }

      var blanks: [UInt8] = []
      var lineBreak: [UInt8] = []
      var trailingBreaks: [UInt8] = []
      while atBlank() || atBreak() {
        if atBlank() {
          if leadingBlanks { skip() } else { read(into: &blanks) }
        } else if leadingBlanks {
          readLine(into: &trailingBreaks)
        } else {
          readLine(into: &lineBreak)
          leadingBlanks = true
        }
      }
      text += leadingBlanks ? fold(lineBreak, trailingBreaks) : blanks
    }
    skip()
    return YAMLToken(kind: .scalar, start: start, text: text, style: single ? .singleQuoted : .doubleQuoted)
  }

  /// What the line breaks between two lines of a flow scalar become.
  private func fold(_ lineBreak: [UInt8], _ trailingBreaks: [UInt8]) -> [UInt8] {
    guard lineBreak.first == 0x0A else { return lineBreak + trailingBreaks }
    return trailingBreaks.isEmpty ? [UInt8(ascii: " ")] : trailingBreaks
  }

  /// Reads an escape in a double-quoted scalar. As in yaml.v3, \' is one and YAML 1.2's \/ is not.
  private mutating func scanEscape(_ start: YAMLMark, into text: inout [UInt8]) throws(YAMLError) {
    let codeLength: Int
    let value: UInt32
    switch Unicode.Scalar(byte(1)) {
    case "0": (codeLength, value) = (0, 0)
    case "a": (codeLength, value) = (0, 0x07)
    case "b": (codeLength, value) = (0, 0x08)
    case "t", "\t": (codeLength, value) = (0, 0x09)
    case "n": (codeLength, value) = (0, 0x0A)
    case "v": (codeLength, value) = (0, 0x0B)
    case "f": (codeLength, value) = (0, 0x0C)
    case "r": (codeLength, value) = (0, 0x0D)
    case "e": (codeLength, value) = (0, 0x1B)
    case " ", "\"", "'", "\\": (codeLength, value) = (0, UInt32(byte(1)))
    case "N": (codeLength, value) = (0, 0x85)
    case "_": (codeLength, value) = (0, 0xA0)
    case "L": (codeLength, value) = (0, 0x2028)
    case "P": (codeLength, value) = (0, 0x2029)
    case "x": (codeLength, value) = (2, 0)
    case "u": (codeLength, value) = (4, 0)
    case "U": (codeLength, value) = (8, 0)
    default: throw failure("found unknown escape character", at: start)
    }
    skip(2)
    var code = value
    for offset in 0..<codeLength {
      guard let digit = hexDigit(offset) else {
        throw failure("did not find expected hexdecimal number", at: start)
      }
      code = code << 4 | digit
    }
    guard let scalar = Unicode.Scalar(code) else {
      throw failure("found invalid Unicode character escape code", at: start)
    }
    text += Array(String(scalar).utf8)
    skip(codeLength)
  }

  private mutating func scanPlainScalar() throws(YAMLError) -> YAMLToken {
    let start = mark
    var text: [UInt8] = []
    // What to add before the next character, once there is one.
    var blanks: [UInt8] = []
    var leadingBlanks = false
    while !atDocumentIndicator(), !at("#") {
      while !atBlankOrEnd() {
        if at(":"), atBlankOrEnd(1) { break }
        if flowLevel > 0, atAny(",?[]{}") { break }
        text += blanks
        blanks = []
        leadingBlanks = false
        read(into: &text)
      }
      guard atBlank() || atBreak() else { break }

      var lineBreak: [UInt8] = []
      var trailingBreaks: [UInt8] = []
      while atBlank() || atBreak() {
        if atBlank() {
          if leadingBlanks, mark.column <= indent, at("\t") {
            throw failure("found a tab character that violates indentation", at: start)
          }
          if leadingBlanks { skip() } else { read(into: &blanks) }
        } else if leadingBlanks {
          readLine(into: &trailingBreaks)
        } else {
          readLine(into: &lineBreak)
          leadingBlanks = true
        }
      }
      if leadingBlanks { blanks = fold(lineBreak, trailingBreaks) }
      if flowLevel == 0, mark.column <= indent { break }
    }
    if leadingBlanks { simpleKeyAllowed = true }
    return YAMLToken(kind: .scalar, start: start, text: text)
  }
}
