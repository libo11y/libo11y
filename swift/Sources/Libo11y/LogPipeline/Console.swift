// The one file that writes to the output of the program. scripts/swift-hygiene.sh allows it nowhere else.

import Dispatch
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
  /// Hears of a line that was lost after its caller had gone on.
  let report: @Sendable (any Error) -> Void

  func write(_ record: Telemetry.LogRecord) throws {
    #if os(iOS)
      let logger = os.Logger(subsystem: "ing.o11y.libo11y", category: record.logger ?? "events")
      let line = String(decoding: record.jsonLine.dropLast(), as: UTF8.self)
      logger.log(level: record.level.logType, "\(line, privacy: .public)")
    #else
      try LineWriter.standardOutput.write(record.jsonLine, record.token, reportLate: report)
    #endif
  }
}

/// Writes lines to a descriptor that the host owns, and that may have nobody at its other end.
///
/// A queue of its own writes, and the caller waits for its line for 100 ms at most. A write to a pipe can wait
/// for ever, and asking first whether there is room does not help when another writer takes that room.
/// After a wait that was too long, callers do not wait again until every line is out. Up to 1 MiB of lines is
/// kept meanwhile, and what does not fit is left out. A closed pipe gives an error and not the signal that
/// would stop the program.
final class LineWriter: Sendable {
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
  static let standardError = LineWriter(STDERR_FILENO, besides: standardOutput)

  /// Whether two descriptors write to one place, as after `2>&1`.
  private static func isOneFile(_ first: Int32, _ second: Int32) -> Bool {
    var (one, other) = (stat(), stat())
    return fstat(first, &one) == 0 && fstat(second, &other) == 0 && one.st_dev == other.st_dev
      && one.st_ino == other.st_ino
  }

  private struct State {
    /// The bytes of the lines that are on their way.
    var pending = 0
    /// Whether a caller has waited too long, and lines from that time are still on their way.
    var isStuck = false
    /// Whether an error stopped a line in its middle.
    var isInLine = false
  }

  /// One line on its way. The lock of the writer guards it.
  private final class Line: @unchecked Sendable {
    var isDone = false
    var failure: Failure?
    /// Whether the caller has gone on, so the queue reports a failure.
    var isLeft = false
    let finished = DispatchSemaphore(value: 0)
  }

  static let capacity = 1 << 20

  private let descriptor: Int32
  let queue: DispatchQueue
  private let state = Lock(State())

  /// Two writers of one place share a queue, or their lines would mix. Another program can still write there.
  init(_ descriptor: Int32, besides other: LineWriter? = nil) {
    self.descriptor = descriptor
    let shared = other.flatMap { Self.isOneFile($0.descriptor, descriptor) ? $0.queue : nil }
    queue = shared ?? DispatchQueue(label: "ing.o11y.libo11y.console")
  }

  /// Throws when the line is lost, or calls `reportLate` when that happens after this call. A line that has not
  /// started when `token` is retired is not written.
  func write(
    _ bytes: [UInt8], _ token: RecordingToken? = nil, reportLate: @escaping @Sendable (any Error) -> Void = { _ in }
  ) throws {
    let waits = try state.withLock { state in
      // Otherwise each caller waits for its own line, so there are never more lines than threads.
      guard !state.isStuck || state.pending + bytes.count <= Self.capacity else { throw Failure(code: ETIMEDOUT) }
      state.pending += bytes.count
      return !state.isStuck
    }
    let line = Line()
    queue.async { [self] in
      let failure = token?.isRetired == true ? nil : writeAll(bytes)
      let isLeft = state.withLock { state in
        state.pending -= bytes.count
        // The next caller would wait for all that is still ahead of it.
        if state.pending == 0 { state.isStuck = false }
        (line.isDone, line.failure) = (true, failure)
        return line.isLeft
      }
      line.finished.signal()
      // Not on this queue, because the report can write a line itself.
      if isLeft, let failure { DispatchQueue.global().async { reportLate(failure) } }
    }
    if waits { _ = line.finished.wait(timeout: .now() + .milliseconds(100)) }
    let failure = state.withLock { state in
      if !line.isDone {
        line.isLeft = true
        if waits { state.isStuck = true }
      }
      return line.failure
    }
    if let failure { throw failure }
  }

  /// Runs on the queue, so lines never mix.
  private func writeAll(_ line: [UInt8]) -> Failure? {
    var rest = ((state.withLock { $0.isInLine } ? [UInt8(ascii: "\n")] : []) + line)[...]
    while !rest.isEmpty {
      let (count, code) = Self.write(rest, descriptor)
      if count > 0 {
        rest = rest.dropFirst(count)
        state.withLock { $0.isInLine = !rest.isEmpty }
      } else if count < 0, code == EAGAIN {
        var ready = pollfd(fd: descriptor, events: Int16(POLLOUT), revents: 0)
        poll(&ready, 1, -1)
      } else if count == 0 || code != EINTR {
        return Failure(code: count == 0 ? EIO : code)
      }
    }
    return nil
  }

  private static func write(_ bytes: ArraySlice<UInt8>, _ descriptor: Int32) -> (count: Int, code: Int32) {
    bytes.withUnsafeBytes { buffer in
      withoutBrokenPipeSignal(descriptor) {
        #if canImport(Darwin)
          let count = Darwin.write(descriptor, buffer.baseAddress, buffer.count)
        #else
          let count = Glibc.write(descriptor, buffer.baseAddress, buffer.count)
        #endif
        return (count, errno)
      }
    }
  }
}

#if canImport(Darwin)
  /// The writes that are on their way, and the descriptors that must send the signal again after them.
  /// Standard output and standard error can be one open file, which has one flag for both, so the flag stays
  /// until the last write has ended. Another process that shares the file can still change it.
  private let quietWrites = Lock((count: 0, descriptors: [Int32]()))
#endif

/// Runs `body`, which writes to `descriptor`, so that a pipe without a reader sends no SIGPIPE. How the
/// process handles that signal stays as it is.
private func withoutBrokenPipeSignal<Result>(_ descriptor: Int32, _ body: () -> Result) -> Result {
  #if canImport(Darwin)
    // The signal goes to the process here, so no thread can hold it back. The descriptor can.
    quietWrites.withLock { writes in
      writes.count += 1
      if fcntl(descriptor, F_GETNOSIGPIPE) == 0, !writes.descriptors.contains(descriptor) {
        writes.descriptors.append(descriptor)
      }
      _ = fcntl(descriptor, F_SETNOSIGPIPE, 1)
    }
    defer {
      quietWrites.withLock { writes in
        writes.count -= 1
        if writes.count == 0 {
          for descriptor in writes.descriptors { _ = fcntl(descriptor, F_SETNOSIGPIPE, 0) }
          writes.descriptors = []
        }
      }
    }
    return body()
  #else
    // The signal goes to the thread that writes. It is held back, and taken away when this write sent it,
    // which it also does when the pipe closes after a part of the bytes.
    var (signals, before, pending) = (sigset_t(), sigset_t(), sigset_t())
    sigemptyset(&signals)
    sigaddset(&signals, SIGPIPE)
    pthread_sigmask(SIG_BLOCK, &signals, &before)
    sigpending(&pending)
    let wasPending = sigismember(&pending, SIGPIPE) == 1
    let result = body()
    if !wasPending {
      var now = timespec()
      while sigtimedwait(&signals, nil, &now) < 0, errno == EINTR {}
    }
    pthread_sigmask(SIG_SETMASK, &before, nil)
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
