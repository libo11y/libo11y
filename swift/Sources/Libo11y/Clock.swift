import Foundation

/// Nanoseconds since 1970, and 0 for a date before that.
func nanoseconds(_ date: Date) -> UInt64 {
  // A `Double` cannot hold today's date in nanoseconds, so the second and its fraction go separately.
  let second = date.timeIntervalSince1970.rounded(.down)
  guard second >= 0, let whole = UInt64(exactly: second), whole < 1 << 33 else { return second > 0 ? .max : 0 }
  return whole * 1_000_000_000 + UInt64((date.timeIntervalSince1970 - second) * 1e9)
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
