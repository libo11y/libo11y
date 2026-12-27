import Libo11yPolicy
import Libo11ySpec

/// Builds the bodies of OTLP requests.
///
/// It writes the messages that libo11y sends and nothing else. The numbers are those of opentelemetry-proto
/// 1.11. The tests read them back with types that protoc makes from its files.
enum OTLPRequest {
  /// What the spans and events of libo11y itself are filed under.
  static let scopeName = "github.com/libo11y/libo11y/swift"

  /// An `ExportTraceServiceRequest`.
  static func traces(_ spans: [SpanData], _ resource: Resource) -> [UInt8] {
    request(resource, [(scopeName, spans)]) { $0.span($1) }
  }

  /// An `ExportLogsServiceRequest`. The records of each logger have the logger's label as their scope, in the
  /// order in which the labels first appear.
  static func logs(_ records: [Telemetry.LogRecord], _ resource: Resource) -> [UInt8] {
    var scopes: [(name: String, items: [Telemetry.LogRecord])] = []
    var indices: [String: Int] = [:]
    for record in records {
      let name = record.logger ?? scopeName
      if let index = indices[name] {
        scopes[index].items.append(record)
      } else {
        indices[name] = scopes.count
        scopes.append((name, [record]))
      }
    }
    return request(resource, scopes) { $0.logRecord($1) }
  }

  /// The requests of all signals nest the same way, with the same numbers.
  private static func request<Item>(
    _ resource: Resource, _ scopes: [(name: String, items: [Item])], _ write: (inout ProtobufWriter, Item) -> Void
  ) -> [UInt8] {
    var writer = ProtobufWriter()
    writer.message(1) { writer in
      writer.message(1) { $0.attributes(1, resource.attributes) }
      for scope in scopes {
        writer.message(2) { writer in
          writer.message(1) { writer in
            writer.string(1, scope.name)
            if scope.name == scopeName { writer.string(2, libo11yVersion) }
          }
          for item in scope.items { writer.message(2) { write(&$0, item) } }
        }
      }
      writer.string(3, Spec.schemaURL)
    }
    return writer.bytes
  }
}

extension ProtobufWriter {
  /// `KeyValue` messages, in the byte order of their keys, so equal attributes give equal bytes.
  fileprivate mutating func attributes(_ field: Int, _ attributes: [String: AttributeValue]) {
    for key in attributes.keysInByteOrder() {
      guard let value = attributes[key] else { continue }
      message(field) { writer in
        writer.string(1, key)
        writer.message(2) { $0.value(value) }
      }
    }
  }

  /// The fields of an `AnyValue`. The policy bounds how deep a value nests.
  private mutating func value(_ value: AttributeValue) {
    switch value {
    case .string(let text): string(1, text, alwaysWrites: true)
    case .bool(let flag): varint(2, flag ? 1 : 0, alwaysWrites: true)
    case .int(let number): int(3, number, alwaysWrites: true)
    case .double(let number): fixed64(4, number.bitPattern, alwaysWrites: true)
    case .array(let elements):
      message(5) { writer in
        for element in elements { writer.message(1) { $0.value(element) } }
      }
    case .map(let members): message(6) { $0.attributes(1, members) }
    case .bytes(let content): bytes(7, content, alwaysWrites: true)
    }
  }

  fileprivate mutating func span(_ span: SpanData) {
    bytes(1, span.context.traceID.bytes)
    bytes(2, span.context.spanID.bytes)
    string(3, span.context.traceState.description)
    if let parent = span.parent { bytes(4, parent.spanID.bytes) }
    string(5, span.name)
    varint(6, span.kind.number)
    fixed64(7, span.startTime)
    fixed64(8, span.endTime)
    attributes(9, span.attributes)
    count(10, span.droppedAttributeCount)
    for event in span.events {
      message(11) { writer in
        writer.fixed64(1, event.time)
        writer.string(2, event.name)
        writer.attributes(3, event.attributes)
        writer.count(4, event.droppedAttributeCount)
      }
    }
    count(12, span.droppedEventCount)
    for link in span.links {
      message(13) { writer in
        writer.bytes(1, link.context.traceID.bytes)
        writer.bytes(2, link.context.spanID.bytes)
        writer.string(3, link.context.traceState.description)
        writer.attributes(4, link.attributes)
        writer.count(5, link.droppedAttributeCount)
        writer.fixed32(6, Self.flags(link.context, isRemote: link.context.isRemote))
      }
    }
    count(14, span.droppedLinkCount)
    switch span.status {
    case .unset: break
    case .ok: message(15) { $0.varint(3, 1) }
    case .error(let description):
      message(15) { writer in
        writer.string(2, description)
        writer.varint(3, 2)
      }
    }
    fixed32(16, Self.flags(span.context, isRemote: span.parent?.isRemote ?? false))
  }

  /// The W3C flags, a bit that says that the next one is known, and whether the parent or the linked span is
  /// in another service.
  private static func flags(_ context: Telemetry.SpanContext, isRemote: Bool) -> UInt32 {
    UInt32(context.flags) | 0x100 | (isRemote ? 0x200 : 0)
  }

  fileprivate mutating func logRecord(_ record: Telemetry.LogRecord) {
    fixed64(1, record.nanoseconds)
    varint(2, UInt64(record.level.severityNumber))
    string(3, record.level.severityText)
    message(5) { $0.string(1, record.message, alwaysWrites: true) }
    var attributes = record.attributes
    if let source = record.source {
      // What the application wrote under these names stays.
      for (key, value) in [
        ("code.file.path", .string(source.file)), ("code.function.name", .string(source.function)),
        ("code.line.number", .int(Int(source.line))),
      ] as [(String, AttributeValue)] where attributes[key] == nil {
        attributes[key] = value
      }
    }
    self.attributes(6, attributes)
    count(7, record.droppedAttributeCount)
    if let span = record.spanContext {
      fixed32(8, UInt32(span.flags))
      bytes(9, span.traceID.bytes)
      bytes(10, span.spanID.bytes)
    }
    fixed64(11, record.nanoseconds)
    string(12, record.eventName ?? "")
  }
}

extension Telemetry.Span.Kind {
  fileprivate var number: UInt64 {
    switch self {
    case .internal: 1
    case .server: 2
    case .client: 3
    case .producer: 4
    case .consumer: 5
    }
  }
}

/// What a collector said about a request that it took.
struct PartialSuccess: Equatable {
  let rejected: Int
  let message: String

  /// Reads an `Export*ServiceResponse`, which is the same for each signal. Returns nil when the collector took
  /// everything and had nothing to say, or when the reply is not such a message.
  init?(_ response: [UInt8]) {
    var (rejected, message) = (0, "")
    do {
      var reader = ProtobufReader(response[...])
      while let (field, value) = try reader.next() {
        guard field == 1, case .bytes(let inner) = value else { continue }
        var reader = ProtobufReader(inner)
        while let (field, value) = try reader.next() {
          switch (field, value) {
          case (1, .varint(let count)): rejected = Int(Int64(bitPattern: count))
          case (2, .bytes(let text)): message = String(decoding: text, as: UTF8.self)
          default: break
          }
        }
      }
    } catch { return nil }
    guard rejected != 0 || !message.isEmpty else { return nil }
    (self.rejected, self.message) = (rejected, message)
  }
}
