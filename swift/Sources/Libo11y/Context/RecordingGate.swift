/// Permission to record, from one opening of a gate to its closing.
///
/// Work keeps the token it started with. The part of the pipeline that stores the work checks the token
/// under its own lock, and closing the gate retires the token before it clears those parts. So nothing that
/// started before the gate closed is stored after it.
package final class RecordingToken: Sendable {
  /// nil for a gate that never closes, which then costs nothing to check.
  private let retired: Lock<Bool>?

  fileprivate init(canRetire: Bool) { retired = canRetire ? Lock(false) : nil }

  package var isRetired: Bool { retired?.withLock { $0 } ?? false }

  fileprivate func retire() { retired?.withLock { $0 = true } }
}

/// The permission that a value was made with. It is not part of the value, so it never makes two values
/// differ.
struct Provenance: Sendable, Hashable {
  let token: RecordingToken?

  /// Whether the permission has ended. A value from another service has none, and never ends.
  var isRetired: Bool { token?.isRetired ?? false }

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
