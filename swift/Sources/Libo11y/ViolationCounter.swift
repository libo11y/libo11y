import Libo11yPolicy
import Libo11ySpec

/// Counts what breaks the specification, by signal and rule. The metric `o11y.schema.violations` reports it.
final class ViolationCounter: Sendable {
  struct Key: Hashable {
    let signal: Spec.Signal
    let rule: String
  }

  private struct State {
    /// What setup found, which no consent covers.
    var ofSetup: [Key: Int] = [:]
    /// What was found in work with `token`.
    var ofWork: [Key: Int] = [:]
    var token: RecordingToken?
  }

  private let state = Lock(State())

  /// Counts what the policy found in work with `token`. The counts end with their token.
  func add(_ violations: Violations, on signal: Spec.Signal, _ token: RecordingToken) {
    guard !violations.isEmpty else { return }
    state.withLock { state in
      guard !token.isRetired else { return }
      let token = token.handleToken
      if state.token !== token { (state.ofWork, state.token) = ([:], token) }
      for (rule, count) in violations.byRule { state.ofWork[Key(signal: signal, rule: rule), default: 0] += count }
    }
  }

  /// Counts a rule that the resource breaks.
  func add(resourceRule rule: String, _ count: Int = 1) {
    state.withLock { $0.ofSetup[Key(signal: .resource, rule: rule), default: 0] += count }
  }

  /// The totals of setup and of the work that may be recorded now.
  var totals: [Key: Int] {
    state.withLock { state in
      state.token?.isRetired == false ? state.ofSetup.merging(state.ofWork, uniquingKeysWith: +) : state.ofSetup
    }
  }
}
