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
  func write(_ record: Telemetry.LogRecord) throws {
    #if os(iOS)
      let logger = os.Logger(subsystem: "ing.o11y.libo11y", category: record.logger ?? "events")
      let line = String(decoding: record.jsonLine.dropLast(), as: UTF8.self)
      logger.log(level: record.level.logType, "\(line, privacy: .public)")
    #else
      try LineWriter.standardOutput.write(record.jsonLine)
    #endif
  }
}

/// Writes lines to a descriptor that the host owns, and that may have nobody at its other end.
///
/// A closed pipe gives an error and not the signal that would stop the program. A pipe that nobody reads
/// holds a thread for a moment once, and after that a line is left out until somebody reads again.
struct LineWriter: Sendable {
  struct Failure: Error, CustomStringConvertible {
    let code: Int32
    var description: String {
      #if canImport(Darwin)
        // `strerror` gives every thread the same buffer here.
        withUnsafeTemporaryAllocation(of: CChar.self, capacity: 256) { buffer in
          guard let text = buffer.baseAddress, strerror_r(code, text, buffer.count) == 0 else {
            return "writing to the console: error \(code)"
          }
          return "writing to the console: " + String(cString: text)
        }
      #else
        "writing to the console: " + String(cString: strerror(code))
      #endif
    }
  }

  static let standardOutput = LineWriter(STDOUT_FILENO)
  static let standardError = LineWriter(STDERR_FILENO)

  private struct State {
    /// Whether the last line did not get through in time.
    var isStalled = false
    /// Whether a line stopped in its middle.
    var isInLine = false
  }

  private let descriptor: Int32
  /// Keeps the lines of two threads apart.
  private let state = Lock(State())

  init(_ descriptor: Int32) { self.descriptor = descriptor }

  func write(_ line: [UInt8]) throws {
    try state.withLock { state in
      var rest = ((state.isInLine ? [UInt8(ascii: "\n")] : []) + line)[...]
      let deadline = Clock.monotonic() + (state.isStalled ? 0 : 100_000_000)
      while !rest.isEmpty {
        let now = Clock.monotonic()
        var ready = pollfd(fd: descriptor, events: Int16(POLLOUT), revents: 0)
        let count = poll(&ready, 1, now < deadline ? Int32((deadline - now) / 1_000_000) + 1 : 0)
        if count == 0 {
          state.isStalled = true
          throw Failure(code: ETIMEDOUT)
        }
        // A pipe that is ready takes this many bytes at once, so the write does not wait.
        let written =
          count < 0 ? -1 : withoutBrokenPipeSignal(descriptor) { Self.write(rest.prefix(Int(PIPE_BUF)), descriptor) }
        if written > 0 {
          rest = rest.dropFirst(written)
          state.isInLine = !rest.isEmpty
        } else if written == 0 || errno != EINTR && errno != EAGAIN {
          throw Failure(code: written == 0 ? EIO : errno)
        } else if now >= deadline {
          state.isStalled = true
          throw Failure(code: ETIMEDOUT)
        }
      }
      state.isStalled = false
    }
  }

  private static func write(_ bytes: ArraySlice<UInt8>, _ descriptor: Int32) -> Int {
    bytes.withUnsafeBytes { buffer in
      #if canImport(Darwin)
        Darwin.write(descriptor, buffer.baseAddress, buffer.count)
      #else
        Glibc.write(descriptor, buffer.baseAddress, buffer.count)
      #endif
    }
  }
}

/// Runs `body`, which writes to `descriptor`, so that a pipe without a reader sends no SIGPIPE. How the
/// process handles that signal stays as it is.
private func withoutBrokenPipeSignal(_ descriptor: Int32, _ body: () -> Int) -> Int {
  #if canImport(Darwin)
    // The signal goes to the process here, so no thread can hold it back. The descriptor can.
    let before = fcntl(descriptor, F_GETNOSIGPIPE)
    _ = fcntl(descriptor, F_SETNOSIGPIPE, 1)
    defer {
      let code = errno
      if before == 0 { _ = fcntl(descriptor, F_SETNOSIGPIPE, 0) }
      errno = code
    }
    return body()
  #else
    // The signal goes to the thread that writes. It is held back, and taken away when this write sent it.
    var (signals, before, pending) = (sigset_t(), sigset_t(), sigset_t())
    sigemptyset(&signals)
    sigaddset(&signals, SIGPIPE)
    sigpending(&pending)
    let wasPending = sigismember(&pending, SIGPIPE) == 1
    pthread_sigmask(SIG_BLOCK, &signals, &before)
    let result = body()
    let code = errno
    if result < 0, code == EPIPE, !wasPending {
      var now = timespec()
      sigtimedwait(&signals, nil, &now)
    }
    pthread_sigmask(SIG_SETMASK, &before, nil)
    errno = code
    return result
  #endif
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
      try? LineWriter.standardError.write(Array((text + "\n").utf8))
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
