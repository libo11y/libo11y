/// Permission to record, from one opening of a gate to its closing.
///
/// Work keeps the token it started with. The part of the pipeline that stores the work checks the token
/// under its own lock, and closing the gate retires the token before it clears those parts. So nothing that
/// started before the gate closed is stored after it.
package final class RecordingToken: Sendable {
  /// Binds work begun without permission, even when the gate subsequently opens.
  static let unavailable: RecordingToken = {
    let token = RecordingToken(canRetire: true)
    _ = token.retire()
    return token
  }()

  private struct Retirement {
    var isRetired = false
    /// What to call when it is retired, by number.
    var observers: [Int: @Sendable () -> Void] = [:]
    var lastNumber = 0
  }

  /// nil for a gate that never closes, which then costs nothing to check.
  private let retirement: Lock<Retirement>?
  /// Other permissions that the work depends on, because it continues what another handle gave out.
  private let others: [RecordingToken]
  /// The permission of the handle that does the work.
  private let own: RecordingToken?

  fileprivate init(canRetire: Bool) {
    retirement = canRetire ? Lock(Retirement()) : nil
    (others, own) = ([], nil)
  }

  fileprivate init(_ token: RecordingToken, and others: [RecordingToken]) {
    retirement = nil
    self.others = [token] + others
    own = token.handleToken
  }

  /// Whether it can ever be retired.
  var canRetire: Bool { retirement != nil || !others.isEmpty }

  package var isRetired: Bool { retirement?.withLock { $0.isRetired } ?? others.contains(where: \.isRetired) }

  /// The permissions of single gates that it depends on, without those that never end.
  var parts: [RecordingToken] { retirement == nil ? others.flatMap(\.parts) : [self] }

  /// How many wait for its end.
  var observerCount: Int { retirement?.withLock { $0.observers.count } ?? 0 }

  /// Calls `body` when one of `tokens` is retired, or now when one is already. Returns what ends this.
  static func whenRetired(
    _ tokens: some Sequence<RecordingToken>, _ body: @escaping @Sendable () -> Void
  ) -> @Sendable () -> Void {
    let parts = Dictionary(tokens.flatMap(\.parts).map { (ObjectIdentifier($0), $0) }) { first, _ in first }
    let numbers = parts.mapValues { $0.observe(body) }
    return { for (id, number) in numbers { parts[id]?.retirement?.withLock { $0.observers[number] = nil } } }
  }

  private func observe(_ body: @escaping @Sendable () -> Void) -> Int {
    let number: Int? = retirement?.withLock { state in
      if state.isRetired { return nil }
      state.lastNumber += 1
      state.observers[state.lastNumber] = body
      return state.lastNumber
    }
    if number == nil { body() }
    return number ?? 0
  }

  /// The token that the gate of the handle gave.
  var handleToken: RecordingToken { own ?? self }

  /// Returns what to call after the lock of the gate.
  fileprivate func retire() -> [@Sendable () -> Void] {
    retirement?.withLock { state in
      state.isRetired = true
      defer { state.observers = [:] }
      return Array(state.observers.values)
    } ?? []
  }
}

/// The permissions that a value depends on: that of the handle that gave it out, and those of every handle it
/// went through before. They are not part of the value, so they never make two values differ.
struct Provenance: Sendable, Hashable {
  private var tokens: [RecordingToken] = []

  /// Whether one of the permissions has ended. A value from another service has none, and never ends.
  var isRetired: Bool { tokens.contains(where: \.isRetired) }

  mutating func add(_ token: RecordingToken) {
    // A server's permission never ends, so its values carry nothing.
    if token.canRetire, !tokens.contains(where: { $0 === token }) { tokens.append(token) }
  }

  mutating func add(_ other: Provenance) {
    for token in other.tokens { add(token) }
  }

  /// A token for work with `token` that also uses this value. It is retired as soon as one of them is.
  func joined(to token: RecordingToken) -> RecordingToken {
    let others = tokens.filter { $0 !== token.handleToken }
    return others.isEmpty ? token : RecordingToken(token, and: others)
  }

  static func == (left: Provenance, right: Provenance) -> Bool { true }
  func hash(into hasher: inout Hasher) {}
}

/// Whether a handle may record. The gate of a server is always open. The gate of an app with RUM is open
/// while the person consents.
package final class RecordingGate: Sendable {
  private let current: Lock<RecordingToken?>

  private init(_ token: RecordingToken?) { current = Lock(token) }

  /// A gate that is always open.
  package static func alwaysOpen() -> RecordingGate { RecordingGate(RecordingToken(canRetire: false)) }

  /// A gate that starts closed.
  package static func closed() -> RecordingGate { RecordingGate(nil) }

  /// The token for work that starts now, or nil while the gate is closed.
  package var token: RecordingToken? { current.withLock { $0 } }

  /// Has no effect on an open gate.
  package func open() {
    current.withLock { if $0 == nil { $0 = RecordingToken(canRetire: true) } }
  }

  /// Retires the token. The caller then clears what was stored with it.
  package func close() {
    let observers = current.withLock { token in
      defer { token = nil }
      return token?.retire() ?? []
    }
    for observer in observers { observer() }
  }
}
