/// Writes a protobuf message.
///
/// As protobuf does, it leaves out a field with the default value of its type. `alwaysWrites` is for a field of
/// a `oneof`, where leaving it out would mean that nothing is set.
struct ProtobufWriter {
  private(set) var bytes: [UInt8] = []

  mutating func varint(_ field: Int, _ value: UInt64, alwaysWrites: Bool = false) {
    guard value != 0 || alwaysWrites else { return }
    tag(field, 0)
    append(value)
  }

  mutating func int(_ field: Int, _ value: Int, alwaysWrites: Bool = false) {
    varint(field, UInt64(bitPattern: Int64(value)), alwaysWrites: alwaysWrites)
  }

  /// A count of 32 bits, which stays at the largest one.
  mutating func count(_ field: Int, _ value: Int) { varint(field, UInt64(UInt32(clamping: value))) }

  mutating func fixed64(_ field: Int, _ value: UInt64, alwaysWrites: Bool = false) {
    guard value != 0 || alwaysWrites else { return }
    tag(field, 1)
    withUnsafeBytes(of: value.littleEndian) { bytes.append(contentsOf: $0) }
  }

  mutating func fixed32(_ field: Int, _ value: UInt32) {
    guard value != 0 else { return }
    tag(field, 5)
    withUnsafeBytes(of: value.littleEndian) { bytes.append(contentsOf: $0) }
  }

  mutating func bytes(_ field: Int, _ value: some Collection<UInt8>, alwaysWrites: Bool = false) {
    guard !value.isEmpty || alwaysWrites else { return }
    tag(field, 2)
    append(UInt64(value.count))
    bytes.append(contentsOf: value)
  }

  mutating func string(_ field: Int, _ value: String, alwaysWrites: Bool = false) {
    bytes(field, value.utf8, alwaysWrites: alwaysWrites)
  }

  /// Many numbers of 64 bits in one field.
  mutating func packed(_ field: Int, _ values: [UInt64]) {
    guard !values.isEmpty else { return }
    tag(field, 2)
    append(UInt64(values.count * 8))
    for value in values { withUnsafeBytes(of: value.littleEndian) { bytes.append(contentsOf: $0) } }
  }

  /// A message inside this one, which is written also when it is empty.
  mutating func message(_ field: Int, _ body: (inout ProtobufWriter) -> Void) {
    var inner = ProtobufWriter()
    body(&inner)
    bytes(field, inner.bytes, alwaysWrites: true)
  }

  private mutating func tag(_ field: Int, _ wireType: UInt64) { append(UInt64(field) << 3 | wireType) }

  private mutating func append(_ value: UInt64) {
    var rest = value
    while rest >= 0x80 {
      bytes.append(UInt8(truncatingIfNeeded: rest) | 0x80)
      rest >>= 7
    }
    bytes.append(UInt8(rest))
  }
}

/// Reads the fields of a protobuf message that somebody else wrote.
struct ProtobufReader {
  enum Value {
    case varint(UInt64)
    case bytes(ArraySlice<UInt8>)
    /// A number of 32 or 64 bits. No message that libo11y reads has one.
    case fixed
  }

  private var rest: ArraySlice<UInt8>

  init(_ bytes: ArraySlice<UInt8>) { rest = bytes }

  /// The next field, or nil at the end. It throws when the text is no protobuf message.
  mutating func next() throws(Malformed) -> (field: UInt64, value: Value)? {
    if rest.isEmpty { return nil }
    let tag = try varint()
    let field = tag >> 3
    guard field > 0 else { throw Malformed() }
    switch tag & 7 {
    case 0: return (field, .varint(try varint()))
    case 1: _ = try take(8)
    case 2: return (field, .bytes(try take(varint())))
    case 5: _ = try take(4)
    default: throw Malformed()
    }
    return (field, .fixed)
  }

  struct Malformed: Error {}

  private mutating func take(_ count: UInt64) throws(Malformed) -> ArraySlice<UInt8> {
    guard count <= rest.count else { throw Malformed() }
    let taken = rest.prefix(Int(count))
    rest = rest.dropFirst(Int(count))
    return taken
  }

  private mutating func varint() throws(Malformed) -> UInt64 {
    var value: UInt64 = 0
    for shift in stride(from: UInt64(0), to: 70, by: 7) {
      guard let byte = rest.popFirst() else { throw Malformed() }
      value |= UInt64(byte & 0x7F) << shift
      if byte < 0x80 { return value }
    }
    throw Malformed()
  }
}
