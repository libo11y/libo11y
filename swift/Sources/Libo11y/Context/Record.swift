import Libo11yPolicy

extension Telemetry {
  /// Collects attributes during one piece of work, such as a request, for one wide log record at its end.
  ///
  /// ``Telemetry/withRecord(_:)-(_(Record)->Result)`` makes one current, and ``Telemetry/emit(_:as:attributes:)``
  /// writes it. Every method can be called from any thread, so parallel work adds to one record.
  public final class Record: Sendable {
    private let attributes = Lock<[String: AttributeValue]>([:])

    public init() {}

    /// Sets an attribute, and replaces one with the same key.
    public func set(_ key: String, _ value: AttributeValue) {
      attributes.withLock { $0[key] = value }
    }

    /// Adds to a count, such as the queries of a request. A count that would pass the largest `Int` stays
    /// there, and a value of another type is replaced.
    public func add(_ amount: Int = 1, to key: String) {
      attributes.withLock { attributes in
        guard case .int(let current) = attributes[key] else { return attributes[key] = .int(amount) }
        let (sum, isTooLarge) = current.addingReportingOverflow(amount)
        attributes[key] = .int(isTooLarge ? (amount < 0 ? .min : .max) : sum)
      }
    }

    /// Keeps the largest value, such as the time of the slowest query. A value that is not a number is
    /// ignored, and one of another type is replaced.
    public func max(_ value: Double, for key: String) {
      guard !value.isNaN else { return }
      attributes.withLock { attributes in
        if case .double(let current) = attributes[key], current >= value { return }
        attributes[key] = .double(value)
      }
    }

    /// The attributes until now.
    public var snapshot: [String: AttributeValue] { attributes.withLock { $0 } }
  }
}
