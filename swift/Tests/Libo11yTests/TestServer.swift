import Dispatch
import Foundation
import Libo11yTesting

@testable import Libo11y

/// An HTTP server on this machine that answers with the bytes of the test, however wrong they are.
final class TestServer: Sendable {
  struct Request: Sendable {
    /// The request line and the headers, as they came.
    let head: String
    let body: [UInt8]

    var headers: [String] { head.components(separatedBy: "\r\n").dropFirst().filter { !$0.isEmpty } }
    func header(_ name: String) -> String? {
      headers.first { $0.lowercased().hasPrefix(name.lowercased() + ":") }.map {
        $0.dropFirst(name.count + 1).trimmingCharacters(in: .whitespaces)
      }
    }
  }

  enum Action: Sendable {
    case send([UInt8])
    case pause(Double)
    /// Goes on when the test says so.
    case wait(DispatchSemaphore)
    /// Ends the connection, also in the middle of a reply.
    case close
    /// Keeps the connection open and says nothing more.
    case hang
  }

  private struct State {
    var requests: [Request] = []
    var connections: [Int32] = []
    var connectionCount = 0
    var isStopped = false
  }

  let port: UInt16
  private let listener: Int32
  private let state = Lock(State())
  /// The number of the request, from 0, and the request itself.
  private let answer: @Sendable (Int, Request) -> [Action]
  /// Stops reading a body after this many bytes.
  private let bodyLimit: Int

  init(bodyLimit: Int = .max, _ answer: @escaping @Sendable (Int, Request) -> [Action]) throws {
    self.answer = answer
    self.bodyLimit = bodyLimit
    (listener, port) = try listen(backlog: 16)
    let thread = Thread { [self] in accept() }
    thread.start()
  }

  convenience init(_ reply: String) throws { try self.init { _, _ in [.send(Array(reply.utf8))] } }

  /// A reply with its length.
  static func reply(_ status: Int, _ body: String = "", headers: String = "") -> [UInt8] {
    Array("HTTP/1.1 \(status) X\r\nContent-Length: \(body.utf8.count)\r\n\(headers)\r\n\(body)".utf8)
  }

  var url: String { "http://127.0.0.1:\(port)" }
  var requests: [Request] { state.withLock { $0.requests } }
  var connectionCount: Int { state.withLock { $0.connectionCount } }
  /// How many connections have not ended, or have something left to read.
  var openConnectionCount: Int { state.withLock { $0.connections.count } }

  func stop() {
    let open = state.withLock { state in
      state.isStopped = true
      return state.connections
    }
    for connection in open { shutdown(connection, Int32(SHUT_RDWR)) }
    // This wakes the thread that accepts.
    if let last = try? connect(to: port) { close(last) }
  }

  private func accept() {
    while true {
      #if canImport(Darwin)
        let connection = Darwin.accept(listener, nil, nil)
      #else
        let connection = Glibc.accept(listener, nil, nil)
      #endif
      guard connection >= 0 else { continue }
      let isStopped = state.withLock { state in
        if !state.isStopped {
          state.connections.append(connection)
          state.connectionCount += 1
        }
        return state.isStopped
      }
      if isStopped {
        close(connection)
        close(listener)
        return
      }
      Thread { [self] in
        serve(connection)
        state.withLock { $0.connections.removeAll { $0 == connection } }
        close(connection)
      }.start()
    }
  }

  private func serve(_ connection: Int32) {
    ignoreBrokenPipe(connection)
    var buffer: [UInt8] = []
    func more() -> Bool {
      var part = [UInt8](repeating: 0, count: 65_536)
      let count = read(connection, &part, part.count)
      buffer += part.prefix(max(count, 0))
      return count > 0
    }
    while true {
      var end = buffer.firstRange(of: Array("\r\n\r\n".utf8))
      while end == nil {
        guard more() else { return }
        end = buffer.firstRange(of: Array("\r\n\r\n".utf8))
      }
      guard let end else { return }
      let head = String(decoding: buffer[..<end.lowerBound], as: UTF8.self)
      buffer.removeSubrange(..<end.upperBound)
      let length = min(Request(head: head, body: []).header("Content-Length").flatMap { Int($0) } ?? 0, bodyLimit)
      while buffer.count < length { guard more() else { return } }
      let request = Request(head: head, body: Array(buffer.prefix(length)))
      buffer.removeFirst(length)
      let index = state.withLock { state in
        state.requests.append(request)
        return state.requests.count - 1
      }
      for action in answer(index, request) {
        switch action {
        case .send(let bytes): if !sendAll(bytes, connection) { return }
        case .pause(let seconds): usleep(UInt32(seconds * 1e6))
        case .wait(let semaphore): semaphore.wait()
        case .close: return
        case .hang:
          while more() {}
          return
        }
      }
    }
  }
}

func unusedPort() throws -> UInt16 {
  let (descriptor, port) = try listen(backlog: 1)
  close(descriptor)
  return port
}
