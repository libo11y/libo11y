import Libo11yPolicy

extension Telemetry {
  /// Collects attributes during one piece of work, such as a request, for one wide log record at its end.
  ///
  /// ``Telemetry/withRecord(_:)-(_(Record)->Result)`` makes one, and ``emit(as:attributes:)`` writes it. Every
  /// method can be called from any thread, so parallel work adds to one record. A record that was made while
  /// nothing may be recorded, or before the person withdrew consent, stays empty and writes nothing.
  public final class Record: Sendable {
    private let telemetry: Telemetry
    private let token: RecordingToken?
    private let attributes = Lock<[String: AttributeValue]>([:])

    init(_ telemetry: Telemetry, _ token: RecordingToken?) {
      self.telemetry = telemetry
      self.token = token
    }

    private func change(_ change: (inout [String: AttributeValue]) -> Void) {
      attributes.withLock { attributes in
        if let token, !token.isRetired { change(&attributes) } else { attributes = [:] }
      }
    }

    /// Writes the attributes as one event. `added` wins over what the record collected.
    public func emit(as name: String, attributes added: [String: AttributeValue] = [:]) {
      guard let token else { return }
      let attributes = snapshot.merging(added) { _, added in added }
      telemetry.log(.info, name, attributes, eventName: name, .init(context: telemetry.currentContext, token: token))
    }

    /// Sets an attribute, and replaces one with the same key.
    public func set(_ key: String, _ value: AttributeValue) {
      change { $0[key] = value }
    }

    /// Adds to a count, such as the queries of a request. A count that would pass the largest `Int` stays
    /// there, and a value of another type is replaced.
    public func add(_ amount: Int = 1, to key: String) {
      change { attributes in
        guard case .int(let current) = attributes[key] else { return attributes[key] = .int(amount) }
        let (sum, isTooLarge) = current.addingReportingOverflow(amount)
        attributes[key] = .int(isTooLarge ? (amount < 0 ? .min : .max) : sum)
      }
    }

    /// Keeps the largest value, such as the time of the slowest query. A value that is not a number is
    /// ignored, and one of another type is replaced.
    public func max(_ value: Double, for key: String) {
      guard !value.isNaN else { return }
      change { attributes in
        if case .double(let current) = attributes[key], current >= value { return }
        attributes[key] = .double(value)
      }
    }

    /// The attributes until now.
    public var snapshot: [String: AttributeValue] {
      var copy: [String: AttributeValue] = [:]
      change { copy = $0 }
      return copy
    }
  }
}
