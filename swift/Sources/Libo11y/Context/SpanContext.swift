extension Telemetry {
  /// The ID of a trace: 16 bytes, and 32 lowercase hexadecimal digits as text.
  public struct TraceID: Sendable, Hashable, CustomStringConvertible {
    let high: UInt64
    let low: UInt64

    init(high: UInt64, low: UInt64) {
      self.high = high
      self.low = low
    }

    /// Returns nil unless `hex` is 32 lowercase hexadecimal digits that are not all zero.
    public init?(hex: some StringProtocol) {
      guard hex.utf8.count == 32, let high = UInt64(lowercaseHex: hex.utf8.prefix(16)),
        let low = UInt64(lowercaseHex: hex.utf8.dropFirst(16)), high | low != 0
      else { return nil }
      self.init(high: high, low: low)
    }

    static func random() -> TraceID {
      // The low half decides about sampling by ratio, so it is never zero on its own.
      TraceID(high: .random(in: 0...UInt64.max), low: .random(in: 1...UInt64.max))
    }

    public var bytes: [UInt8] { high.bigEndianBytes + low.bigEndianBytes }
    public var description: String { high.lowercaseHex + low.lowercaseHex }
  }

  /// The ID of a span: 8 bytes, and 16 lowercase hexadecimal digits as text.
  public struct SpanID: Sendable, Hashable, CustomStringConvertible {
    let value: UInt64

    init(value: UInt64) { self.value = value }

    /// Returns nil unless `hex` is 16 lowercase hexadecimal digits that are not all zero.
    public init?(hex: some StringProtocol) {
      guard hex.utf8.count == 16, let value = UInt64(lowercaseHex: hex.utf8), value != 0 else { return nil }
      self.init(value: value)
    }

    static func random() -> SpanID { SpanID(value: .random(in: 1...UInt64.max)) }

    public var bytes: [UInt8] { value.bigEndianBytes }
    public var description: String { value.lowercaseHex }
  }

  /// What identifies a span to other services. The IDs are always valid.
  public struct SpanContext: Sendable, Hashable {
    static let sampledFlag: UInt8 = 0x01
    static let randomFlag: UInt8 = 0x02

    public let traceID: TraceID
    public let spanID: SpanID
    /// The W3C trace flags.
    public let flags: UInt8
    public let traceState: TraceState
    /// Whether it came from another service.
    public let isRemote: Bool
    /// A span of a grant that has ended starts nothing in the next one.
    var provenance: Provenance

    public init(
      traceID: TraceID, spanID: SpanID, flags: UInt8 = 0, traceState: TraceState = TraceState(),
      isRemote: Bool = false
    ) {
      self.init(
        traceID: traceID, spanID: spanID, flags: flags, traceState: traceState, isRemote: isRemote,
        provenance: Provenance())
    }

    init(
      traceID: TraceID, spanID: SpanID, flags: UInt8, traceState: TraceState, isRemote: Bool = false,
      provenance: Provenance
    ) {
      self.provenance = provenance
      self.traceID = traceID
      self.spanID = spanID
      self.flags = flags
      self.traceState = traceState
      self.isRemote = isRemote
    }

    public var isSampled: Bool { flags & Self.sampledFlag != 0 }
  }
}

extension UInt64 {
  /// Returns nil when a byte is not one of `0-9` and `a-f`. The caller checks the length.
  fileprivate init?(lowercaseHex digits: some Sequence<UInt8>) {
    var value: UInt64 = 0
    for digit in digits {
      switch digit {
      case UInt8(ascii: "0")...UInt8(ascii: "9"): value = value << 4 | UInt64(digit - UInt8(ascii: "0"))
      case UInt8(ascii: "a")...UInt8(ascii: "f"): value = value << 4 | UInt64(digit - UInt8(ascii: "a") + 10)
      default: return nil
      }
    }
    self = value
  }

  fileprivate var bigEndianBytes: [UInt8] {
    (0..<8).map { UInt8(truncatingIfNeeded: self >> UInt64(56 - 8 * $0)) }
  }

  fileprivate var lowercaseHex: String {
    let digits = String(self, radix: 16)
    return String(repeating: "0", count: 16 - digits.utf8.count) + digits
  }
}
