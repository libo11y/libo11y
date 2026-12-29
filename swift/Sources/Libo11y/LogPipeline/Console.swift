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
      if record.token?.isRetired != true { logger.log(level: record.level.logType, "\(line, privacy: .public)") }
    #else
      try LineWriter.standardOutput.write(record.jsonLine, record.token, reportLate: report)
    #endif
  }

  /// Waits until the lines from before this call are written or lost, or until `deadline`.
  static func drain(by deadline: DispatchTime) {
    #if !os(iOS)
      LineWriter.standardOutput.drain(by: deadline)
    #endif
  }
}

/// Writes lines to a descriptor that the host owns, and that may have nobody at its other end.
///
/// A write to a pipe can wait for ever, and asking first whether there is room does not help when another writer
/// takes that room. So a queue of its own writes, and no caller waits longer than 100 ms:
///
/// - At first a caller waits for its own line.
/// - Once that has taken too long, callers only add their lines to the backlog, until it is empty.
/// - When the backlog has 1 MiB, a caller waits for room, which slows the program to the speed of the reader.
/// - A line is lost when it gets no room in time. While the reader takes nothing at all, that is at once.
///
/// A closed pipe gives an error and not the signal that would stop the program.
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
    // Some sockets have no number.
    return fstat(first, &one) == 0 && fstat(second, &other) == 0 && one.st_dev == other.st_dev
      && one.st_ino == other.st_ino && one.st_ino != 0
  }

  private struct State {
    /// The bytes that are still to be written.
    var pending = 0
    /// The bytes that were ever written, to see whether somebody reads.
    var written = 0
    /// Whether a line has taken too long, and the backlog from that time is not yet empty.
    var isBehind = false
    /// Whether a caller has waited in vain, and nothing was written since.
    var isStalled = false
    /// Whether an error stopped a line in its middle.
    var isInLine = false
    /// Callers that wait for room.
    var waiting: [DispatchSemaphore] = []

    /// Takes bytes off the backlog, because they are written or lost.
    mutating func remove(_ count: Int) {
      pending -= count
      if pending == 0 { isBehind = false }
      for caller in waiting { caller.signal() }
      waiting = []
    }

    /// Notes that a caller has waited since `written` bytes were written.
    mutating func giveUp(since written: Int) {
      if self.written == written { isStalled = true }
    }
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
  /// How long a caller waits at most.
  private let patience: DispatchTimeInterval
  let queue: DispatchQueue
  private let state: Lock<State>

  /// Two writers of one place share a queue and its state, or their lines would mix. Another program can still
  /// write there.
  init(
    _ descriptor: Int32, besides other: LineWriter? = nil, patience: DispatchTimeInterval = .milliseconds(100)
  ) {
    self.descriptor = descriptor
    self.patience = patience
    let shared = other.flatMap { Self.isOneFile($0.descriptor, descriptor) ? $0 : nil }
    queue = shared?.queue ?? DispatchQueue(label: "ing.o11y.libo11y.console")
    state = shared?.state ?? Lock(State())
  }

  /// Throws when the line is lost, or calls `reportLate` when that happens after this call. Nothing more is
  /// written of a line once `token` is retired, except what the system has already been given.
  func write(
    _ bytes: [UInt8], _ token: RecordingToken? = nil, reportLate: @escaping @Sendable (any Error) -> Void = { _ in }
  ) throws {
    let deadline = DispatchTime.now() + patience
    let (waits, written) = try reserve(bytes.count, until: deadline)
    let line = Line()
    queue.async { [self] in
      let failure = writeAll(bytes, token)
      let isLeft = state.withLock { _ in
        (line.isDone, line.failure) = (true, failure)
        return line.isLeft
      }
      line.finished.signal()
      if isLeft, let failure { Self.reports.async { reportLate(failure) } }
    }
    if waits { _ = line.finished.wait(timeout: deadline) }
    let failure = state.withLock { state in
      if !line.isDone {
        line.isLeft = true
        // Without a backlog the line is about to be done.
        if waits, state.pending > 0 {
          state.isBehind = true
          state.giveUp(since: written)
        }
      }
      return line.failure
    }
    if let failure { throw failure }
  }

  /// Waits until the lines from before this call are written or lost, or until `deadline`.
  func drain(by deadline: DispatchTime) {
    let isDone = DispatchSemaphore(value: 0)
    queue.async { isDone.signal() }
    _ = isDone.wait(timeout: deadline)
  }

  /// Takes room in the backlog, or throws when there is none in time. Returns whether the caller waits for its
  /// line, and how much was written before.
  private func reserve(_ count: Int, until deadline: DispatchTime) throws -> (waits: Bool, written: Int) {
    var start: Int?
    while true {
      let caller = DispatchSemaphore(value: 0)
      let isLate = DispatchTime.now() >= deadline
      let result: (waits: Bool, written: Int)? = try state.withLock { state in
        // Unless the writer is behind, each caller waits for its own line, so there are never more lines than
        // threads.
        if !state.isBehind || state.pending + count <= Self.capacity {
          state.pending += count
          return (!state.isBehind, state.written)
        }
        if isLate { state.giveUp(since: start ?? state.written) }
        guard !isLate, !state.isStalled else { throw Failure(code: ETIMEDOUT) }
        start = start ?? state.written
        state.waiting.append(caller)
        return nil
      }
      if let result { return result }
      _ = caller.wait(timeout: deadline)
    }
  }

  /// Late failures, one at a time, and not on the queue of the lines, because a report can write a line itself.
  private static let reports = DispatchQueue(label: "ing.o11y.libo11y.console-errors")

  /// Runs on the queue, so lines never mix.
  private func writeAll(_ line: [UInt8], _ token: RecordingToken?) -> Failure? {
    var rest = ((state.withLock { $0.isInLine } ? [UInt8(ascii: "\n")] : []) + line)[...]
    var pending = line.count
    defer { state.withLock { $0.remove(pending) } }
    while !rest.isEmpty, token?.isRetired != true {
      // In parts, to see that somebody reads, and to stop when the grant ends.
      let (count, code) = Self.write(rest.prefix(1 << 14), descriptor)
      if count > 0 {
        rest = rest.dropFirst(count)
        state.withLock { state in
          state.isInLine = !rest.isEmpty
          state.isStalled = false
          state.written += count
          // The rest can have a line break in front that is not part of the line.
          state.remove(pending - min(pending, rest.count))
        }
        pending = min(pending, rest.count)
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
