extension Telemetry {
  /// The W3C `tracestate`: what tracing systems add to a trace for themselves.
  public struct TraceState: Sendable, Hashable, CustomStringConvertible {
    /// The most members a trace state holds.
    public static let maximumCount = 32

    private var members: [Member] = []

    private struct Member: Sendable, Hashable {
      let key: String
      let value: String
    }

    /// A trace state with no members.
    public init() {}

    /// Reads a `tracestate` header. Returns nil when a member is malformed, a key repeats or there are
    /// more than ``maximumCount`` members, because the W3C specification then drops the whole header.
    public init?(header: String) {
      for item in header.utf8.split(separator: UInt8(ascii: ",")) {
        guard let equals = item.firstIndex(of: UInt8(ascii: "=")) else { return nil }
        let key = item[..<equals].drop(while: isBlank)
        var value = item[item.index(after: equals)...]
        while let last = value.last, isBlank(last) { value.removeLast() }
        let member = Member(key: String(decoding: key, as: UTF8.self), value: String(decoding: value, as: UTF8.self))
        guard isValid(member), self[member.key] == nil, members.count < Self.maximumCount else { return nil }
        members.append(member)
      }
    }

    public var isEmpty: Bool { members.isEmpty }

    public subscript(key: String) -> String? { members.first { $0.key == key }?.value }

    /// A copy with `key` set to `value` in the first place, where the system that changed the trace state
    /// last goes. The last member makes room when there are too many. Returns nil when the W3C
    /// specification does not allow the key or the value.
    public func setting(_ key: String, to value: String) -> TraceState? {
      let member = Member(key: key, value: value)
      guard isValid(member) else { return nil }
      var copy = self
      copy.members = Array(([member] + members.filter { $0.key != key }).prefix(Self.maximumCount))
      return copy
    }

    /// The text of the header.
    public var description: String { members.map { "\($0.key)=\($0.value)" }.joined(separator: ",") }

    /// A key is a lowercase letter with up to 255 more characters, or `tenant@system`. A value is up to 256
    /// printable ASCII characters without `,` and `=` that do not end in a space.
    private func isValid(_ member: Member) -> Bool {
      func isKey(_ part: Substring.UTF8View, _ first: String, _ limit: Int) -> Bool {
        guard let start = part.first, first.utf8.contains(start), part.count <= limit else { return false }
        return part.allSatisfy { (letters + digits + "_-*/").utf8.contains($0) }
      }
      let letters = "abcdefghijklmnopqrstuvwxyz"
      let digits = "0123456789"
      let key = member.key[...].utf8
      let isKnownKey: Bool
      if let at = key.firstIndex(of: UInt8(ascii: "@")) {
        isKnownKey =
          isKey(key[..<at], letters + digits, 241) && isKey(key[key.index(after: at)...], letters, 14)
      } else {
        isKnownKey = isKey(key, letters, 256)
      }
      let value = member.value.utf8
      return isKnownKey && (1...256).contains(value.count) && value.last != UInt8(ascii: " ")
        && value.allSatisfy { (0x20...0x7E).contains($0) && $0 != UInt8(ascii: ",") && $0 != UInt8(ascii: "=") }
    }
  }
}

private func isBlank(_ byte: UInt8) -> Bool { byte == UInt8(ascii: " ") || byte == UInt8(ascii: "\t") }
