import Foundation

package func sendAll(_ bytes: [UInt8], _ connection: Int32) -> Bool {
  #if canImport(Darwin)
    let flags: Int32 = 0
  #else
    let flags = Int32(MSG_NOSIGNAL)
  #endif
  var rest = bytes[...]
  while !rest.isEmpty {
    let count = rest.withUnsafeBytes { send(connection, $0.baseAddress, $0.count, flags) }
    if count < 0 && errno == EINTR { continue }
    guard count > 0 else { return false }
    rest = rest.dropFirst(count)
  }
  return true
}

package func ignoreBrokenPipe(_ connection: Int32) {
  #if canImport(Darwin)
    var on: Int32 = 1
    setsockopt(connection, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
  #endif
}

package struct SocketFailure: Error { let code = errno }

#if canImport(Darwin)
  private let streamType = SOCK_STREAM
#else
  private let streamType = Int32(SOCK_STREAM.rawValue)
#endif

private func withLoopback<Result>(_ port: UInt16, _ body: (UnsafePointer<sockaddr>, socklen_t) -> Result) -> Result {
  var address = sockaddr_in()
  address.sin_family = sa_family_t(AF_INET)
  address.sin_port = port.bigEndian
  address.sin_addr.s_addr = UInt32(0x7F00_0001).bigEndian
  return withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
  }
}

/// A socket that listens on a free port of this machine.
package func listen(backlog: Int32) throws -> (Int32, UInt16) {
  let descriptor = socket(AF_INET, streamType, 0)
  guard descriptor >= 0 else { throw SocketFailure() }
  var ready = false
  defer { if !ready { close(descriptor) } }
  guard withLoopback(0, { bind(descriptor, $0, $1) }) == 0, listen(descriptor, backlog) == 0
  else { throw SocketFailure() }
  var address = sockaddr_in()
  var length = socklen_t(MemoryLayout<sockaddr_in>.size)
  let result = withUnsafeMutablePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(descriptor, $0, &length) }
  }
  guard result == 0 else { throw SocketFailure() }
  ready = true
  return (descriptor, UInt16(bigEndian: address.sin_port))
}

package func connect(to port: UInt16) throws -> Int32 {
  let descriptor = socket(AF_INET, streamType, 0)
  guard descriptor >= 0 else { throw SocketFailure() }
  guard withLoopback(port, { connect(descriptor, $0, $1) }) == 0 else {
    let error = SocketFailure()
    close(descriptor)
    throw error
  }
  return descriptor
}
