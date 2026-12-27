import Dispatch
import Foundation

/// Nanoseconds since 1970, and 0 for a date before that.
func nanoseconds(_ date: Date) -> UInt64 {
  // A `Double` cannot hold today's date in nanoseconds, so the second and its fraction go separately.
  let second = date.timeIntervalSince1970.rounded(.down)
  // The largest `UInt64` is 18,446,744,073.7 seconds, in the year 2554.
  guard second >= 0, second < 18_446_744_073 else { return second > 0 ? .max : 0 }
  return UInt64(second) * 1_000_000_000 + UInt64((date.timeIntervalSince1970 - second) * 1e9)
}

extension DispatchQueue {
  /// Runs `body` at `deadline`. `asyncAfter` may be late by a tenth of the time, for the battery, which is too
  /// much when somebody waits. Returns what ends the timer and frees `body` before that.
  @discardableResult
  func async(atDeadline deadline: DispatchTime, _ body: @escaping @Sendable () -> Void) -> @Sendable () -> Void {
    let timer = DispatchSource.makeTimerSource(flags: .strict, queue: self)
    timer.schedule(deadline: deadline, leeway: .milliseconds(1))
    timer.setEventHandler {
      // This also ends the timer's hold on itself.
      timer.cancel()
      body()
    }
    timer.resume()
    let handle = TimerHandle(timer: timer)
    return { handle.timer.cancel() }
  }

  /// For timers whose work is short.
  static let timers = DispatchQueue(label: "ing.o11y.libo11y.timers", qos: .userInitiated)
}

/// A source can be cancelled from any thread, which its type does not say on every platform.
private struct TimerHandle: @unchecked Sendable {
  let timer: any DispatchSourceTimer
}

/// The time of day, read once and then counted on a clock that nobody sets.
///
/// A span has the one of its parent. So it lies inside its parent, also when the time of day changes or the
/// thread pauses between two readings.
struct SteadyClock: Sendable {
  let start: UInt64
  private let monotonicStart: UInt64

  init() {
    monotonicStart = Clock.monotonic()
    start = Clock.now()
  }

  /// Nanoseconds since 1970.
  var now: UInt64 { start &+ (Clock.monotonic() &- monotonicStart) }
}

/// Reads the system's clocks in nanoseconds.
enum Clock {
  /// Nanoseconds since 1970.
  static func now() -> UInt64 { read(CLOCK_REALTIME) }

  /// Nanoseconds on a clock that nobody can set back.
  static func monotonic() -> UInt64 { read(CLOCK_MONOTONIC) }

  private static func read(_ clock: clockid_t) -> UInt64 {
    var time = timespec()
    clock_gettime(clock, &time)
    return UInt64(clamping: time.tv_sec) &* 1_000_000_000 &+ UInt64(clamping: time.tv_nsec)
  }
}
