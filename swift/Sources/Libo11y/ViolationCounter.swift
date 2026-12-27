import Libo11yPolicy
import Libo11ySpec

/// Counts what breaks the specification, by signal and rule. The metric `o11y.schema.violations` reports it.
final class ViolationCounter: Sendable {
  struct Key: Hashable {
    let signal: Spec.Signal
    let rule: String
  }

  private let counts = Lock<[Key: Int]>([:])

  func add(_ violations: Violations, on signal: Spec.Signal) {
    guard !violations.isEmpty else { return }
    for (rule, count) in violations.byRule { add(rule, count, on: signal) }
  }

  func add(_ rule: String, _ count: Int = 1, on signal: Spec.Signal) {
    counts.withLock { $0[Key(signal: signal, rule: rule), default: 0] += count }
  }

  /// The totals since the handle was made.
  var totals: [Key: Int] { counts.withLock { $0 } }
}
