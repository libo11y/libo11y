#if canImport(Darwin)
  import Darwin
#else
  import Glibc
#endif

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
