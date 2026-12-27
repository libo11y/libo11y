// The one file that writes to the output of the program. scripts/swift-hygiene.sh allows it nowhere else.

import Logging

#if canImport(os)
  import os
#endif
#if canImport(Darwin)
  import Darwin
#else
  import Glibc
#endif

/// Writes each record as a line of JSON to standard output, or to the unified log on iOS.
struct ConsoleSink: Telemetry.LogSink {
  struct Failure: Error, CustomStringConvertible {
    let code: Int32
    var description: String { "writing to standard output: " + String(cString: strerror(code)) }
  }

  /// Keeps the lines of two threads apart when one needs several writes.
  private static let lock = Lock(())

  func write(_ record: Telemetry.LogRecord) throws {
    #if os(iOS)
      let logger = os.Logger(subsystem: "ing.o11y.libo11y", category: record.logger ?? "events")
      let line = String(decoding: record.jsonLine.dropLast(), as: UTF8.self)
      logger.log(level: record.level.logType, "\(line, privacy: .public)")
    #else
      try Self.lock.withLock { _ in try Self.write(record.jsonLine, to: STDOUT_FILENO) }
    #endif
  }

  static func write(_ bytes: [UInt8], to descriptor: Int32) throws {
    var rest = bytes[...]
    while !rest.isEmpty {
      let count = rest.withUnsafeBytes { buffer in
        #if canImport(Darwin)
          Darwin.write(descriptor, buffer.baseAddress, buffer.count)
        #else
          Glibc.write(descriptor, buffer.baseAddress, buffer.count)
        #endif
      }
      if count >= 0 {
        rest = rest.dropFirst(count)
      } else if errno == EAGAIN {
        // Standard output is a pipe that does not block and is full. Wait a little for its reader.
        var descriptors = pollfd(fd: descriptor, events: Int16(POLLOUT), revents: 0)
        if poll(&descriptors, 1, 100) == 0 { throw Failure(code: EAGAIN) }
      } else if errno != EINTR {
        throw Failure(code: errno)
      }
    }
  }
}

/// Reports libo11y's own problems, when the application has no error handler: to standard error, or to the
/// unified log on iOS. It never uses the log pipeline, because that may be what failed.
final class DefaultErrorHandler: Sendable {
  private struct State {
    var tokens = 5.0
    var last = Clock.monotonic()
    var suppressed = 0
  }

  private let state = Lock(State())

  func report(_ message: String) {
    // At most five at once, and then one every 10 seconds, so a failing exporter cannot flood the output.
    let suppressed: Int? = state.withLock { state in
      let now = Clock.monotonic()
      state.tokens = min(state.tokens + Double(now - state.last) / 10e9, 5)
      state.last = now
      guard state.tokens >= 1 else {
        state.suppressed += 1
        return nil
      }
      state.tokens -= 1
      defer { state.suppressed = 0 }
      return state.suppressed
    }
    guard let suppressed else { return }
    let text = "o11y: telemetry error: \(message)" + (suppressed > 0 ? " (\(suppressed) more were not shown)" : "")
    #if os(iOS)
      os.Logger(subsystem: "ing.o11y.libo11y", category: "errors").warning("\(text, privacy: .public)")
    #else
      try? ConsoleSink.write(Array((text + "\n").utf8), to: STDERR_FILENO)
    #endif
  }
}

#if os(iOS)
  extension Logging.Logger.Level {
    fileprivate var logType: OSLogType {
      switch self {
      case .trace, .debug: .debug
      case .info: .info
      case .notice, .warning: .default
      case .error: .error
      case .critical: .fault
      }
    }
  }
#endif
