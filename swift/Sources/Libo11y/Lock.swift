#if canImport(os)
  import os

  /// Guards `State` with an unfair lock.
  ///
  /// Swift's own `Mutex` needs iOS 18, and Thread Sanitizer does not understand it on Linux.
  package struct Lock<State>: @unchecked Sendable {
    private let lock: OSAllocatedUnfairLock<State>

    package init(_ state: State) { lock = OSAllocatedUnfairLock(uncheckedState: state) }

    /// Calls `body` with the state. `body` must not call code of the application, or take this lock.
    package func withLock<Result>(_ body: (inout State) throws -> Result) rethrows -> Result {
      try lock.withLockUnchecked(body)
    }
  }
#else
  import Glibc

  /// Guards `State` with a pthread mutex.
  ///
  /// Swift's own `Mutex` needs iOS 18, and Thread Sanitizer does not understand it on Linux.
  package struct Lock<State>: @unchecked Sendable {
    private final class Storage {
      var state: State
      let mutex: UnsafeMutablePointer<pthread_mutex_t>

      init(_ state: State) {
        self.state = state
        mutex = .allocate(capacity: 1)
        mutex.initialize(to: pthread_mutex_t())
        pthread_mutex_init(mutex, nil)
      }

      deinit {
        pthread_mutex_destroy(mutex)
        mutex.deallocate()
      }
    }

    private let storage: Storage

    package init(_ state: State) { storage = Storage(state) }

    /// Calls `body` with the state. `body` must not call code of the application, or take this lock.
    package func withLock<Result>(_ body: (inout State) throws -> Result) rethrows -> Result {
      pthread_mutex_lock(storage.mutex)
      defer { pthread_mutex_unlock(storage.mutex) }
      return try body(&storage.state)
    }
  }
#endif

/// Calls `body` for the first value and forgets it then, so what it holds is not kept until a timer has fired.
func callingOnce<Value>(_ body: @escaping @Sendable (Value) -> Void) -> @Sendable (Value) -> Void {
  let body = Lock<(@Sendable (Value) -> Void)?>(body)
  return { value in body.withLock { $0.take() }?(value) }
}
