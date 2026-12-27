#if canImport(Darwin)
  import Dispatch
  import Foundation
  import Security

  /// Sends requests with a `URLSession` that only libo11y uses.
  final class URLSessionTransport: HTTPTransport {
    private struct State {
      /// nil once the transport has stopped. A task that is made in a session after that throws an exception that
      /// Swift cannot catch, so both happen under the lock.
      var session: URLSession?
    }

    private let delegate: Delegate
    private let state: Lock<State>

    /// Trusts only what `anchors` signed, or what the system trusts when it is nil.
    init(anchors: [SecCertificate]?) {
      let configuration = URLSessionConfiguration.ephemeral
      configuration.httpCookieStorage = nil
      configuration.urlCredentialStorage = nil
      configuration.urlCache = nil
      configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
      delegate = Delegate(anchors)
      let queue = OperationQueue()
      queue.underlyingQueue = delegate.queue
      state = Lock(
        State(session: URLSession(configuration: configuration, delegate: delegate, delegateQueue: queue)))
    }

    /// The session keeps its delegate until it is invalidated.
    deinit { state.withLock { $0.session.take() }?.invalidateAndCancel() }

    func send(
      _ request: HTTPRequest, completion: @escaping @Sendable (HTTPOutcome) -> Void
    ) -> @Sendable () -> Void {
      guard request.isAllowed else {
        completion(.cancelled)
        return {}
      }
      guard let url = URL(string: request.url) else {
        completion(.failed("Foundation cannot read the URL"))
        return {}
      }
      var content = URLRequest(url: url)
      content.httpMethod = "POST"
      for header in request.headers { content.setValue(header.value, forHTTPHeaderField: header.name) }
      let made = state.withLock { [content] in $0.session?.uploadTask(with: content, from: Data(request.body)) }
      guard let task = made else {
        completion(.cancelled)
        return {}
      }
      delegate.start(task, request, completion)
      return { [weak delegate, id = task.taskIdentifier] in delegate?.cancel(id) }
    }

    func stop(by deadline: DispatchTime, completion: @escaping @Sendable (Bool) -> Void) {
      delegate.whenInvalid(by: deadline, completion)
      state.withLock { $0.session.take() }?.invalidateAndCancel()
    }
  }

  /// Follows each request on `queue`, which is also where the session calls it.
  private final class Delegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private struct Transfer {
      let task: URLSessionTask
      let request: HTTPRequest
      let completion: @Sendable (HTTPOutcome) -> Void
      /// What has arrived from the collector.
      var reply: HTTPReply?
      /// What to say without a reply when libo11y ended the request.
      var ending: HTTPOutcome?
      /// Whether the server answered with something else than HTTP.
      var isForeign = false
    }

    let queue = DispatchQueue(label: "ing.o11y.libo11y.http", qos: .utility)
    private let anchors: [SecCertificate]?
    private var transfers: [Int: Transfer] = [:]
    private var isInvalid = false
    private var waiting: [@Sendable (Bool) -> Void] = []

    init(_ anchors: [SecCertificate]?) { self.anchors = anchors }

    func start(
      _ task: URLSessionTask, _ request: HTTPRequest, _ completion: @escaping @Sendable (HTTPOutcome) -> Void
    ) {
      queue.async { [self] in
        let id = task.taskIdentifier
        transfers[id] = Transfer(task: task, request: request, completion: completion)
        // The limits of a session begin again with every byte that arrives.
        queue.asyncAfter(deadline: request.deadline) { [weak self] in self?.end(id, .timedOut("no answer")) }
        if request.mayGoOn != nil { watch(id) }
        task.resume()
      }
    }

    /// Asks again whether the request may go on. The session says too rarely how far a request is.
    private func watch(_ id: Int) {
      queue.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
        guard let self, let transfer = transfers[id], transfer.reply == nil else { return }
        if transfer.request.isAllowed { watch(id) } else { end(id, .cancelled) }
      }
    }

    func cancel(_ id: Int) { queue.async { [self] in end(id, .cancelled) } }

    /// Ends the task with this number, unless it has ended.
    private func end(_ id: Int, _ ending: HTTPOutcome) {
      guard let transfer = transfers[id] else { return }
      transfers[id]?.ending = ending
      transfer.task.cancel()
    }

    func whenInvalid(by deadline: DispatchTime, _ completion: @escaping @Sendable (Bool) -> Void) {
      queue.async { [self] in
        if isInvalid { return completion(true) }
        let isCalled = Lock(false)
        let once: @Sendable (Bool) -> Void = { hasEnded in
          let isFirst = isCalled.withLock { called in
            defer { called = true }
            return !called
          }
          if isFirst { completion(hasEnded) }
        }
        waiting.append(once)
        queue.asyncAfter(deadline: deadline) { once(false) }
      }
    }

    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: (any Error)?) {
      isInvalid = true
      for completion in waiting { completion(true) }
      waiting = []
    }

    func urlSession(
      _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
      completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
      guard let anchors, let trust = challenge.protectionSpace.serverTrust,
        challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
      else { return completionHandler(.performDefaultHandling, nil) }
      let isTrusted =
        SecTrustSetAnchorCertificates(trust, anchors as CFArray) == errSecSuccess
        && SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess
        && SecTrustEvaluateWithError(trust, nil)
      completionHandler(
        isTrusted ? .useCredential : .cancelAuthenticationChallenge, isTrusted ? URLCredential(trust: trust) : nil)
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
      completionHandler(nil)
      // The session would first read the whole body, which is of no use.
      transfers[task.taskIdentifier]?.reply = HTTPReply(response, isCut: true)
      task.cancel()
    }

    func urlSession(
      _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
      completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
      guard let response = response as? HTTPURLResponse else { return completionHandler(.cancel) }
      let isRedirect = (300..<400).contains(response.statusCode)
      transfers[dataTask.taskIdentifier]?.reply = HTTPReply(response, isCut: isRedirect)
      completionHandler(isRedirect ? .cancel : .allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      guard var reply = transfers[dataTask.taskIdentifier]?.reply else { return }
      let room = HTTPReply.maximumLength - reply.body.count
      reply.body += data.prefix(room)
      reply.isCut = reply.isCut || data.count > room
      transfers[dataTask.taskIdentifier]?.reply = reply
      if reply.isCut { dataTask.cancel() }
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics
    ) {
      guard let last = metrics.transactionMetrics.last, let response = last.response as? HTTPURLResponse,
        let transfer = transfers[task.taskIdentifier]
      else { return }
      // The session takes any text for an answer of HTTP 0.9 with status 200, so a wrong port would look like a
      // collector that takes everything.
      if last.networkProtocolName == "http/1.1", last.countOfResponseHeaderBytesReceived == 0 {
        transfers[task.taskIdentifier]?.isForeign = true
      } else if transfer.reply == nil {
        // The session keeps a short answer back until it has all of it, so only this knows the status when the
        // rest never comes.
        transfers[task.taskIdentifier]?.reply = HTTPReply(response, isCut: true)
      }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
      guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
      if transfer.isForeign {
        transfer.completion(.failed("the answer is not HTTP"))
      } else if var reply = transfer.reply, transfer.ending != .cancelled {
        reply.isCut = reply.isCut || error != nil
        transfer.completion(.reply(reply))
      } else if let ending = transfer.ending {
        transfer.completion(ending)
      } else if let error = error as NSError? {
        let isCancelled = error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled && anchors == nil
        transfer.completion(
          isCancelled ? .cancelled : .failed("\(error.localizedDescription) (\(error.domain) \(error.code))"))
      } else {
        transfer.completion(.failed("the answer is not HTTP"))
      }
    }
  }

  extension HTTPReply {
    fileprivate init(_ response: HTTPURLResponse, isCut: Bool) {
      self.init(
        status: response.statusCode, retryAfter: response.value(forHTTPHeaderField: "Retry-After"), isCut: isCut)
    }
  }

  /// The certificates in a file in PEM form, or nil when there is none or one is broken.
  func certificates(atPath path: String) -> [SecCertificate]? {
    guard let data = FileManager.default.contents(atPath: path) else { return nil }
    var certificates: [SecCertificate] = []
    for part in String(decoding: data, as: UTF8.self).components(separatedBy: "-----BEGIN CERTIFICATE-----").dropFirst()
    {
      guard let end = part.range(of: "-----END CERTIFICATE-----"),
        let content = Data(base64Encoded: String(part[..<end.lowerBound]), options: .ignoreUnknownCharacters),
        let certificate = SecCertificateCreateWithData(nil, content as CFData)
      else { return nil }
      certificates.append(certificate)
    }
    return certificates.isEmpty ? nil : certificates
  }
#endif
