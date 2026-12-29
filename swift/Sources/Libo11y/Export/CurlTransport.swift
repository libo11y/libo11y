#if os(Linux)
  import CLibo11yCurl
  import Dispatch
  import Glibc

  /// Sends requests with libcurl on a thread of its own, which owns everything of libcurl.
  ///
  /// `URLSession` cannot use a private certificate authority or a client certificate on Linux, and can stop the
  /// process when it is released.
  final class CurlTransport: HTTPTransport {
    private let loop: Loop

    /// Returns nil when there is no memory or no thread. ``TransportProblem/start()`` must have returned nil.
    init?() {
      guard let loop = Loop() else { return nil }
      self.loop = loop
    }

    /// Without ``stop(by:completion:)`` the thread ends on its own, and the end of the process waits for it.
    deinit { loop.stop() }

    func send(
      _ request: HTTPRequest, completion: @escaping @Sendable (HTTPOutcome) -> Void
    ) -> @Sendable () -> Void {
      let transfer = Transfer(request, completion)
      guard loop.add(transfer) else {
        completion(.cancelled)
        return {}
      }
      return { [weak loop] in loop?.cancel(transfer) }
    }

    func stop(by deadline: DispatchTime, completion: @escaping @Sendable (Bool) -> Void) {
      loop.stop()
      // Joining blocks, so it needs a thread that nobody else waits for.
      DispatchQueue(label: "ing.o11y.libo11y.join").async { [loop] in completion(loop.join(by: deadline)) }
    }
  }

  /// A request on its way. Only the thread of the loop changes it once it is added.
  private final class Transfer: @unchecked Sendable {
    let request: HTTPRequest
    /// nil once it is called, because the exporter is in it and the thread can keep this until its next turn.
    private var completion: (@Sendable (HTTPOutcome) -> Void)?
    var handle: OpaquePointer?

    init(_ request: HTTPRequest, _ completion: @escaping @Sendable (HTTPOutcome) -> Void) {
      self.request = request
      self.completion = completion
    }

    func finish(_ outcome: HTTPOutcome) { completion.take()?(outcome) }
  }

  private final class Loop: @unchecked Sendable {
    private struct State {
      var added: [Transfer] = []
      var cancelled: [Transfer] = []
      var isStopping = false
    }

    private enum Thread {
      case running(pthread_t)
      /// Somebody joins it.
      case joining
      case ended
    }

    private let curl: OpaquePointer
    private let state = Lock(State())
    private let thread = Lock(Thread.ended)

    init?() {
      guard let curl = libo11y_curl_loop_create() else { return nil }
      self.curl = curl
      var attributes = pthread_attr_t()
      pthread_attr_init(&attributes)
      defer { pthread_attr_destroy(&attributes) }
      pthread_attr_setstacksize(&attributes, 512 * 1024)
      let context = Unmanaged.passRetained(self)
      var id = pthread_t()
      let result = pthread_create(
        &id, &attributes,
        { context in
          guard let context else { return nil }
          let loop = Unmanaged<Loop>.fromOpaque(context).takeRetainedValue()
          libo11y_prepare_thread()
          loop.run()
          return nil
        }, context.toOpaque())
      guard result == 0 else {
        context.release()
        libo11y_curl_loop_free(curl)
        return nil
      }
      let started = id
      thread.withLock { $0 = .running(started) }
      Loop.stopAtExit(self)
    }

    // MARK: From any thread

    /// Returns false when the loop has stopped.
    func add(_ transfer: Transfer) -> Bool {
      wake {
        guard !$0.isStopping else { return false }
        $0.added.append(transfer)
        return true
      }
    }

    func cancel(_ transfer: Transfer) {
      _ = wake {
        guard !$0.isStopping else { return false }
        $0.cancelled.append(transfer)
        return true
      }
    }

    /// Cancels every request and ends the thread. It does not wait for that.
    func stop() {
      _ = wake { state in
        defer { state.isStopping = true }
        return !state.isStopping
      }
    }

    /// Wakes the thread under the lock when `change` returns true, because the thread frees the loop of libcurl
    /// under it.
    private func wake(_ change: (inout State) -> Bool) -> Bool {
      state.withLock { state in
        let isChanged = change(&state)
        if isChanged { libo11y_curl_wake(curl) }
        return isChanged
      }
    }

    /// Waits for the end of a thread that was told to stop. One caller joins it, and another waits for the same
    /// end by its own deadline.
    func join(by deadline: DispatchTime) -> Bool {
      while true {
        let id: pthread_t? = thread.withLock { thread in
          guard case .running(let id) = thread else { return nil }
          thread = .joining
          return id
        }
        // The clock is read once, so the difference cannot be negative.
        let now = DispatchTime.now().uptimeNanoseconds
        let left = deadline.uptimeNanoseconds > now ? deadline.uptimeNanoseconds - now : 0
        if let id {
          let hasEnded = libo11y_join(id, left)
          thread.withLock { $0 = hasEnded ? .ended : .running(id) }
          return hasEnded
        }
        if thread.withLock({ if case .ended = $0 { true } else { false } }) { return true }
        if left == 0 { return false }
        usleep(1_000)
      }
    }

    // MARK: At the end of the process

    private static let live = Lock<[Loop]>([])

    /// OpenSSL frees what it shares when the process ends, which would stop a thread that still uses it. The
    /// handler is registered after libcurl started, so it runs before that.
    private static let exitHandler: Void = {
      owner = getpid()
      atexit {
        // A child process that was forked has no such threads.
        guard getpid() == Loop.owner else { return }
        let loops = Loop.live.withLock { $0 }
        for loop in loops { loop.stop() }
        let deadline = DispatchTime.now() + 2
        for loop in loops { _ = loop.join(by: deadline) }
      }
    }()
    nonisolated(unsafe) private static var owner: pid_t = 0

    private static func stopAtExit(_ loop: Loop) {
      _ = exitHandler
      let others = live.withLock { $0 }
      // Joining those that have ended frees their threads.
      let ended = others.filter { $0.state.withLock { $0.isStopping } && $0.join(by: .now()) }
      live.withLock { live in
        live.removeAll { loop in ended.contains { $0 === loop } }
        live.append(loop)
      }
    }

    // MARK: On its thread

    private func run() {
      var active: [Transfer] = []
      func end(_ transfer: Transfer, _ outcome: HTTPOutcome) {
        active.removeAll { $0 === transfer }
        if let handle = transfer.handle { libo11y_curl_free(curl, handle) }
        transfer.handle = nil
        transfer.finish(outcome)
      }
      /// The collector can have decided before.
      func cancel(_ transfer: Transfer) {
        var result = libo11y_curl_result_t()
        guard let handle = transfer.handle, libo11y_curl_has_reply(handle, &result) else {
          return end(transfer, .cancelled)
        }
        end(transfer, HTTPOutcome(result))
      }
      while true {
        let (added, cancelled, isStopping) = state.withLock { state in
          defer { (state.added, state.cancelled) = ([], []) }
          return (state.added, state.cancelled, state.isStopping)
        }
        for transfer in added {
          active.append(transfer)
          if let refusal = isStopping ? .cancelled : transfer.request.refusal {
            end(transfer, refusal)
          } else if !begin(transfer) {
            end(transfer, .failed("libcurl refused the request"))
          }
        }
        // One that has ended already has had its answer.
        for transfer in cancelled where active.contains(where: { $0 === transfer }) { cancel(transfer) }
        if isStopping {
          for transfer in active { cancel(transfer) }
          break
        }
        // That can have taken a while. After a stop nothing goes out, and the next turn ends what has begun.
        if state.withLock({ $0.isStopping }) { continue }
        libo11y_curl_perform(curl)
        var result = libo11y_curl_result_t()
        while let context = libo11y_curl_next_ended(curl, &result) {
          let transfer = Unmanaged<Transfer>.fromOpaque(context).takeUnretainedValue()
          let isRefused = result.ending == LIBO11Y_CURL_REFUSED
          end(transfer, isRefused ? transfer.request.refusal ?? .cancelled : HTTPOutcome(result))
        }
        libo11y_curl_wait(curl)
      }
      state.withLock { _ in libo11y_curl_loop_free(curl) }
    }

    private func begin(_ transfer: Transfer) -> Bool {
      let request = transfer.request
      var strings: [UnsafeMutablePointer<CChar>?] = []
      defer { for string in strings { free(string) } }
      /// A copy that lives until this returns.
      func copy(_ text: String?) -> UnsafePointer<CChar>? {
        guard let text else { return nil }
        let string = strdup(text)
        strings.append(string)
        return UnsafePointer(string)
      }
      // libcurl takes "name:" as an order to leave the header out, and "name;" as one without a value.
      let headers = request.headers.map { copy($0.value.isEmpty ? "\($0.name);" : "\($0.name): \($0.value)") }
      let now = DispatchTime.now().uptimeNanoseconds
      let left = request.deadline.uptimeNanoseconds > now ? request.deadline.uptimeNanoseconds - now : 0
      transfer.handle = headers.withUnsafeBufferPointer { headers in
        request.body.withUnsafeBufferPointer { body in
          var given = libo11y_curl_request_t()
          given.url = copy(request.url)
          given.headers = headers.baseAddress
          given.header_count = headers.count
          given.body = body.baseAddress
          given.body_length = body.count
          given.certificate_authority = copy(request.certificateAuthority)
          given.client_certificate = copy(request.clientCertificate?.certificate)
          given.client_key = copy(request.clientCertificate?.key)
          given.proxy = copy(request.proxy)
          // 0 would mean no limit.
          given.timeout_ms = Int(clamping: max(left / 1_000_000, 1))
          given.is_allowed = { context in
            guard let context else { return false }
            return Unmanaged<Transfer>.fromOpaque(context).takeUnretainedValue().request.refusal == nil
          }
          // `active` keeps it alive for as long as libcurl has it.
          given.context = Unmanaged.passUnretained(transfer).toOpaque()
          return libo11y_curl_begin(curl, &given)
        }
      }
      return transfer.handle != nil
    }
  }

  extension HTTPOutcome {
    fileprivate init(_ result: libo11y_curl_result_t) {
      let problem = result.problem.map { String(cString: $0) } ?? ""
      switch result.ending {
      case LIBO11Y_CURL_REPLY:
        let body = UnsafeBufferPointer(start: result.body, count: result.body_length)
        self = .reply(
          HTTPReply(
            status: result.status, retryAfter: result.retry_after.map { trimmed(String(cString: $0)) },
            body: Array(body), isCut: result.is_cut))
      // The text of libcurl has the milliseconds in it, so no two would be the same.
      case LIBO11Y_CURL_TIMED_OUT: self = .timedOut("no answer")
      default: self = .failed(problem)
      }
    }
  }
#endif
