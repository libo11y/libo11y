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
      let monotonicStart: UInt64

      mutating func change(_ change: (inout SpanData, SpanLimits) -> Void) {
        change(&data, telemetry.spanLimits)
      }
    }

    /// nil once the span has ended, and for a span that is not recorded.
    private let recording: Lock<Recording?>

    /// A span that is not recorded.
    init(context: SpanContext?) {
      self.context = context
      recording = Lock(nil)
    }

    init(_ data: SpanData, _ telemetry: Telemetry, _ token: RecordingToken) {
      context = data.context
      recording = Lock(
        Recording(data: data, telemetry: telemetry, token: token, monotonicStart: Clock.monotonic()))
    }

    /// Whether what you add to the span is kept. Check it before work that only fills in a span.
    public var isRecording: Bool { recording.withLock { $0 != nil } }

    private func change(_ change: (inout SpanData, SpanLimits) -> Void) {
      recording.withLock { $0?.change(change) }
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
        data.droppedAttributeCount += data.attributes.add(
          attributes, limit: limits.attributeCount, valueLength: limits.attributeValueLength)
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
      let time = time.map(nanoseconds) ?? Clock.now()
      change { data, limits in
        var kept: [String: AttributeValue] = [:]
        let dropped = kept.add(attributes, limit: limits.attributesPerEvent)
        let event = SpanData.Event(name: name, time: time, attributes: kept, droppedAttributeCount: dropped)
        data.droppedEventCount += data.events.appendEvicting(event, limit: limits.eventCount)
      }
    }

    /// Links the span to one that also caused it, such as the sender of one message in a batch.
    public func addLink(to context: SpanContext, attributes: [String: AttributeValue] = [:]) {
      change { $0.addLink(context, attributes, limits: $1) }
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
      guard var ended = recording.withLock({ $0.take() }) else { return }
      // The length comes from a clock that nobody sets, so it is right when the time of day changes.
      let length = Clock.monotonic() - ended.monotonicStart
      ended.data.endTime = max(time.map(nanoseconds) ?? ended.data.startTime + length, ended.data.startTime)
      ended.telemetry.finish(&ended.data, ended.token)
    }
  }
}

extension SpanData {
  mutating func addLink(_ context: Telemetry.SpanContext, _ added: [String: AttributeValue], limits: SpanLimits) {
    var kept: [String: AttributeValue] = [:]
    let dropped = kept.add(added, limit: limits.attributesPerLink)
    let link = Link(context: context, attributes: kept, droppedAttributeCount: dropped)
    droppedLinkCount += links.appendEvicting(link, limit: limits.linkCount)
  }
}

func nanoseconds(_ date: Date) -> UInt64 { UInt64(clamping: Int64(date.timeIntervalSince1970 * 1e9)) }

/// The name of an error's type with its module, such as `Foundation.URLError`.
func typeName(of error: any Error) -> String { String(reflecting: type(of: error)) }
