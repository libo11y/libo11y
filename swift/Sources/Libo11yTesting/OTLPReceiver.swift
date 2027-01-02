import CLibo11yZlib
import Dispatch
import Foundation

/// A loopback OTLP/HTTP endpoint for integration tests. Give the exporter its endpoint
/// and flush before inspecting the requests. Each request must have a Content-Length.
/// Limits the header to 64 KiB and the body to 16 MiB both before and after decompression.
/// Requests are read one at a time with a five-second timeout on each read.
public final class OTLPReceiver: Sendable {
  public struct Request: Sendable {
    public let signal: Spec.Signal
    /// Header names are lowercase.
    public let headers: [String: String]
    /// The uncompressed protobuf message. Applications choose their own decoder.
    public let body: [UInt8]
  }

  public let endpoint: String
  public var requests: [Request] { state.withLock { $0.requests } }

  private struct State {
    var requests: [Request] = []
    var stopped = false
    var client: Int32?
  }
  private let state = Lock(State())
  // Dispatch sources support cancellation from any thread. Linux lacks the Sendable annotation.
  private struct Listener: @unchecked Sendable { let source: any DispatchSourceRead }
  private let listener: Listener

  public init() throws {
    let (socket, port) = try listen(backlog: 16)
    guard fcntl(socket, F_SETFL, O_NONBLOCK) == 0 else {
      let error = SocketFailure()
      close(socket)
      throw error
    }
    endpoint = "http://127.0.0.1:\(port)"
    let source = DispatchSource.makeReadSource(fileDescriptor: socket, queue: DispatchQueue(label: "ing.o11y.receiver"))
    listener = Listener(source: source)
    source.setCancelHandler { close(socket) }
    source.setEventHandler { [state] in
      let client = accept(socket, nil, nil)
      guard client >= 0 else { return }
      defer { close(client) }
      guard
        state.withLock({ state in
          guard !state.stopped else { return false }
          state.client = client
          return true
        })
      else { return }
      defer { state.withLock { $0.client = nil } }
      ignoreBrokenPipe(client)
      var timeout = timeval(tv_sec: 5, tv_usec: 0)
      guard fcntl(client, F_SETFL, 0) == 0,
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0
      else { return }
      let status: String
      if let request = Self.receive(client) {
        state.withLock { if !$0.stopped { $0.requests.append(request) } }
        status = "200 OK"
      } else {
        status = "400 Bad Request"
      }
      let reply =
        "HTTP/1.1 \(status)\r\nContent-Type: application/x-protobuf\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
      _ = sendAll(Array(reply.utf8), client)
    }
    source.activate()
  }

  deinit { stop() }

  /// Stops accepting exports and preserves the requests already received.
  public func stop() {
    state.withLock { state in
      state.stopped = true
      if let client = state.client { shutdown(client, Int32(SHUT_RDWR)) }
    }
    listener.source.cancel()
  }

  private static let limit = 16 << 20

  private static func receive(_ client: Int32) -> Request? {
    var buffer: [UInt8] = []
    var part = [UInt8](repeating: 0, count: 16_384)
    func more() -> Bool {
      var count: Int
      repeat { count = read(client, &part, part.count) } while count < 0 && errno == EINTR
      guard count > 0 else { return false }
      buffer += part.prefix(count)
      return true
    }
    var start = 0
    let separator = Array("\r\n\r\n".utf8)
    while true {
      if let end = buffer[start...].firstRange(of: separator) {
        guard end.upperBound <= 65_536 else { return nil }
        start = end.upperBound
        break
      }
      start = max(0, buffer.count - 3)
      guard buffer.count < 65_536, more() else { return nil }
    }
    let lines = String(decoding: buffer[..<(start - 4)], as: UTF8.self).components(separatedBy: "\r\n")
    guard let line = lines.first?.split(separator: " "), line.count == 3, line[0] == "POST" else { return nil }
    let signal: Spec.Signal
    switch line[1].prefix(while: { $0 != "?" }) {
    case "/v1/traces": signal = .traces
    case "/v1/metrics": signal = .metrics
    case "/v1/logs": signal = .logs
    default: return nil
    }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { return nil }
      let name = line[..<colon].lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      headers[name] = headers[name].map { $0 + ", " + value } ?? value
    }
    guard headers["transfer-encoding"] == nil,
      let length = headers["content-length"].flatMap(Int.init), (0...limit).contains(length)
    else { return nil }
    while buffer.count - start < length { guard more() else { return nil } }
    var body = Array(buffer[start..<(start + length)])
    switch headers["content-encoding"]?.lowercased() {
    case "gzip":
      guard let decoded = decompress(body) else { return nil }
      body = decoded
    case nil, "identity": break
    default: return nil
    }
    return Request(signal: signal, headers: headers, body: body)
  }

  private static func decompress(_ bytes: [UInt8]) -> [UInt8]? {
    var stream = z_stream()
    guard inflateInit2_(&stream, 31, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return nil }
    defer { inflateEnd(&stream) }
    var input = bytes
    return input.withUnsafeMutableBufferPointer { source in
      stream.next_in = source.baseAddress
      stream.avail_in = uInt(source.count)
      var output: [UInt8] = []
      var block = [UInt8](repeating: 0, count: 65_536)
      while true {
        let status = block.withUnsafeMutableBufferPointer { target in
          stream.next_out = target.baseAddress
          stream.avail_out = uInt(target.count)
          return inflate(&stream, Z_NO_FLUSH)
        }
        guard stream.total_out <= limit else { return nil }
        output += block.prefix(block.count - Int(stream.avail_out))
        if status == Z_STREAM_END { return stream.avail_in == 0 ? output : nil }
        guard status == Z_OK else { return nil }
      }
    }
  }
}
