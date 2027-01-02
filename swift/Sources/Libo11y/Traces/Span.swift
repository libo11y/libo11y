import Foundation
import Libo11yPolicy

extension Telemetry {
  /// One operation in a trace.
  ///
  /// ``Telemetry/withSpan(_:kind:parent:attributes:links:_:)`` starts a span, makes it active and ends it.
  /// Every method can be called from any thread, and does nothing on a span that has ended or that is not
  /// recorded.
  public final class Span: Sendable {
    @nonexhaustive
    public enum Kind: Sendable {
      /// Work inside a service.
      case `internal`
      /// Work for a request that came in.
      case server
      /// A request to another service.
      case client
      /// Sending a message.
      case producer
      /// Handling a message.
      case consumer
    }

    @nonexhaustive
    public enum Status: Sendable, Hashable {
      case unset
      /// The operation worked. Nothing changes this status again.
      case ok
      /// The operation failed. The description is not checked for personal data.
      case error(_ description: String = "")
    }

    /// A span that also caused this one, such as the sender of one message in a batch.
    public struct Link: Sendable, Hashable {
      public var context: SpanContext
      public var attributes: [String: AttributeValue]

      public init(to context: SpanContext, attributes: [String: AttributeValue] = [:]) {
        self.context = context
        self.attributes = attributes
      }
    }

    /// What starts a span.
    @nonexhaustive
    public enum Parent: Sendable {
      /// The active span, or the work that ``Telemetry/withPropagation(_:_:)-(_,()->Result)`` continues.
      case current
      /// Nothing. The span starts a trace.
      case none
      case context(SpanContext)
    }

    /// The identity of the span. It is nil when nothing may be recorded and there is no trace to continue.
    public let context: SpanContext?

    private struct Recording {
      var data: SpanData
      let telemetry: Telemetry
      let token: RecordingToken
      let clock: SteadyClock?

      var now: UInt64 { clock?.now ?? Clock.now() }

      mutating func change(_ change: (inout SpanData, SpanLimits) -> Void) {
        change(&data, telemetry.spanLimits)
      }
    }

    /// nil once the span has ended, and for a span that is not recorded.
    private let recording: Lock<Recording?>

    /// nil when the caller gave the start, which this process did not measure.
    let clock: SteadyClock?

    /// A span that is not recorded.
    init(context: SpanContext?) {
      self.context = context
      clock = nil
      recording = Lock(nil)
    }

    init(_ data: SpanData, _ telemetry: Telemetry, _ token: RecordingToken, _ clock: SteadyClock?) {
      context = data.context
      self.clock = clock
      recording = Lock(Recording(data: data, telemetry: telemetry, token: token, clock: clock))
    }

    /// Whether what you add to the span is kept. Check it before work that only fills in a span.
    public var isRecording: Bool { withRecording { $0 != nil } }

    var hasStatus: Bool { withRecording { $0.map { $0.data.status != .unset } ?? false } }

    /// Calls `body` with what is recorded, which is nil from the moment when the gate closes.
    private func withRecording<Result>(_ body: (inout Recording?) -> Result) -> Result {
      // What is forgotten is freed after the lock, because that can run code of the application.
      let (result, _): (Result, Recording?) = recording.withLock { recording in
        let forgotten = recording?.token.isRetired == true ? recording.take() : nil
        return (body(&recording), forgotten)
      }
      return result
    }

    private func change(_ change: (inout SpanData, SpanLimits) -> Void) {
      withRecording { $0?.change(change) }
    }

    /// Replaces the name.
    public func setName(_ name: String) {
      change { data, _ in data.name = name }
    }

    public func setAttribute(_ key: String, _ value: AttributeValue) {
      setAttributes([key: value])
    }

    /// Adds attributes, and replaces those with the same key.
    public func setAttributes(_ attributes: [String: AttributeValue]) {
      change { data, limits in
        data.droppedAttributeCount += data.attributes.add(attributes, limit: limits.attributeCount)
      }
    }

    public func setStatus(_ status: Status) {
      change { data, _ in
        switch (data.status, status) {
        case (.ok, _), (.error, .unset): break
        default: data.status = status
        }
      }
    }

    /// Adds something that happened at one moment.
    public func addEvent(_ name: String, attributes: [String: AttributeValue] = [:], at time: Date? = nil) {
      withRecording { recording in
        guard let now = recording?.now else { return }
        recording?.change { data, limits in
          var kept: [String: AttributeValue] = [:]
          let dropped = kept.add(attributes, limit: limits.attributesPerEvent)
          let event = SpanData.Event(
            name: name, time: time.map(nanoseconds) ?? now, attributes: kept, droppedAttributeCount: dropped)
          data.droppedEventCount += data.events.appendEvicting(event, limit: limits.eventCount)
        }
      }
    }

    /// Links the span to one that also caused it.
    public func addLink(_ link: Link) {
      change { $0.addLink(link, limits: $1) }
    }

    /// Adds an error as an `exception` event. It does not change the status.
    ///
    /// The event has the error's description, which is not checked for personal data.
    public func recordError(_ error: any Error, attributes: [String: AttributeValue] = [:]) {
      guard isRecording else { return }
      let exception: [String: AttributeValue] = [
        "exception.type": .string(typeName(of: error)), "exception.message": .string(String(describing: error)),
      ]
      addEvent("exception", attributes: exception.merging(attributes) { _, added in added })
    }

    /// Ends the span. Later calls do nothing.
    public func end(at time: Date? = nil) {
      _ = endAndMeasure(at: time)
    }

    /// Allows instrumentation to report exactly the elapsed nanoseconds of the span.
    package func endAndMeasure(at time: Date? = nil) -> UInt64? {
      guard var ended = recording.withLock({ $0.take() }) else { return nil }
      ended.data.endTime = max(time.map(nanoseconds) ?? ended.now, ended.data.startTime)
      ended.telemetry.finish(&ended.data, ended.token)
      return ended.data.endTime - ended.data.startTime
    }
  }
}

extension SpanData {
  /// Adds a link, unless its span belongs to a grant that has ended.
  mutating func addLink(_ added: Telemetry.Span.Link, limits: SpanLimits) {
    guard !added.context.provenance.isRetired else { return }
    var kept: [String: AttributeValue] = [:]
    let dropped = kept.add(added.attributes, limit: limits.attributesPerLink)
    let link = Link(context: added.context, attributes: kept, droppedAttributeCount: dropped)
    droppedLinkCount += links.appendEvicting(link, limit: limits.linkCount)
  }
}

/// The name of an error's type with its module, such as `Foundation.URLError`. The name of a private type has
/// a place in memory from Swift, which differs in each process, and that part is left out.
package func typeName(of error: any Error) -> String {
  var name = String(reflecting: type(of: error))
  while let start = name.range(of: "(unknown context at "),
    let end = name.range(of: ").", range: start.upperBound..<name.endIndex)
  {
    name.removeSubrange(start.lowerBound..<end.upperBound)
  }
  return name
}
