/// Permission to record, from one opening of a gate to its closing.
///
/// Work keeps the token it started with. The part of the pipeline that stores the work checks the token
/// under its own lock, and closing the gate retires the token before it clears those parts. So nothing that
/// started before the gate closed is stored after it.
package final class RecordingToken: Sendable {
  /// nil for a gate that never closes, which then costs nothing to check.
  private let retired: Lock<Bool>?
  /// Other permissions that the work depends on, because it continues what another handle gave out.
  private let others: [RecordingToken]
  /// The permission of the handle that does the work.
  private let own: RecordingToken?

  fileprivate init(canRetire: Bool) {
    retired = canRetire ? Lock(false) : nil
    (others, own) = ([], nil)
  }

  fileprivate init(_ token: RecordingToken, and others: [RecordingToken]) {
    retired = nil
    self.others = [token] + others
    own = token.handleToken
  }

  /// Whether it can ever be retired.
  var canRetire: Bool { retired != nil || !others.isEmpty }

  package var isRetired: Bool { retired?.withLock { $0 } ?? others.contains(where: \.isRetired) }

  /// The token that the gate of the handle gave.
  var handleToken: RecordingToken { own ?? self }

  fileprivate func retire() { retired?.withLock { $0 = true } }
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
    current.withLock { token in
      token?.retire()
      token = nil
    }
  }
}
