#if canImport(Darwin)
  import Dispatch
  import Foundation
  import Security

  /// Sends requests with a `URLSession` that only libo11y uses.
  final class URLSessionTransport: HTTPTransport {
    private let delegate: Delegate

    /// Trusts only what `anchors` signed, or what the system trusts when it is nil.
    init(anchors: [SecCertificate]?) {
      let configuration = URLSessionConfiguration.ephemeral
      configuration.httpCookieStorage = nil
      configuration.urlCredentialStorage = nil
      configuration.urlCache = nil
      configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
      // The deadline of the request counts. The usual minute without an answer could come before it.
      configuration.timeoutIntervalForRequest = 604_800
      // The session would name the languages of the person.
      configuration.httpAdditionalHeaders = ["Accept-Language": "*"]
      delegate = Delegate(anchors, configuration)
    }

    /// The session keeps its delegate until it is invalidated.
    deinit { delegate.invalidate() }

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
      let transfer = Transfer(request, content, completion)
      delegate.start(transfer)
      return { [weak delegate] in delegate?.cancel(transfer) }
    }

    func stop(by deadline: DispatchTime, completion: @escaping @Sendable (Bool) -> Void) {
      delegate.whenInvalid(by: deadline, completion)
      delegate.invalidate()
    }
  }

  /// A request on its way. Its variables belong to the queue of the delegate.
  private final class Transfer: @unchecked Sendable {
    let request: HTTPRequest
    let content: URLRequest
    let completion: @Sendable (HTTPOutcome) -> Void
    /// nil before the start and after the end.
    var task: URLSessionTask?
    /// What has arrived from the collector.
    var reply: HTTPReply?
    /// What to say without a reply when libo11y ended the request.
    var ending: HTTPOutcome?
    /// Whether the server answered with something else than HTTP.
    var isForeign = false
    /// Whether the connection had served another request.
    var isReused = false
    var isRepeated = false

    init(_ request: HTTPRequest, _ content: URLRequest, _ completion: @escaping @Sendable (HTTPOutcome) -> Void) {
      (self.request, self.content, self.completion) = (request, content, completion)
    }

    func end(_ ending: HTTPOutcome) {
      guard let task else { return }
      self.ending = ending
      task.cancel()
    }
  }

  /// Follows each request on `queue`, which is also where the session calls it.
  private final class Delegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "ing.o11y.libo11y.http", qos: .utility)
    private let anchors: [SecCertificate]?
    /// nil once it is invalidated. A task that is made after that throws an exception that Swift cannot catch, so
    /// both happen under the lock.
    private let session = Lock<URLSession?>(nil)
    /// By the number of the task.
    private var transfers: [Int: Transfer] = [:]
    private var isInvalid = false
    private var waiting: [@Sendable (Bool) -> Void] = []

    init(_ anchors: [SecCertificate]?, _ configuration: URLSessionConfiguration) {
      self.anchors = anchors
      super.init()
      let operations = OperationQueue()
      operations.underlyingQueue = queue
      let made = URLSession(configuration: configuration, delegate: self, delegateQueue: operations)
      session.withLock { $0 = made }
    }

    // MARK: From any thread

    func start(_ transfer: Transfer) {
      queue.async { [self, transfer] in
        send(transfer)
        guard transfer.task != nil else { return }
        // The limits of a session begin again with every byte that arrives.
        queue.async(atDeadline: transfer.request.deadline) { [weak transfer] in transfer?.end(.timedOut("no answer")) }
        if transfer.request.mayGoOn != nil { watch(transfer) }
      }
    }

    func cancel(_ transfer: Transfer) { queue.async { transfer.end(.cancelled) } }

    func invalidate() { session.withLock { $0.take() }?.invalidateAndCancel() }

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
        queue.async(atDeadline: deadline) { once(false) }
      }
    }

    // MARK: On the queue

    private func send(_ transfer: Transfer) {
      let made = session.withLock { session in
        session?.uploadTask(with: transfer.content, from: Data(transfer.request.body))
      }
      transfer.task = made
      guard let made else { return transfer.completion(.cancelled) }
      transfers[made.taskIdentifier] = transfer
      made.resume()
    }

    /// Asks again whether the request may go on. The session says too rarely how far a request is.
    private func watch(_ transfer: Transfer) {
      queue.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self, weak transfer] in
        guard let self, let transfer, transfer.task != nil, transfer.reply == nil else { return }
        if transfer.request.isAllowed { watch(transfer) } else { transfer.end(.cancelled) }
      }
    }

    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: (any Error)?) {
      isInvalid = true
      for completion in waiting { completion(true) }
      waiting = []
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
      completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
      guard let anchors, let trust = challenge.protectionSpace.serverTrust,
        challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
      else { return completionHandler(.performDefaultHandling, nil) }
      var problem: CFError?
      let isTrusted =
        SecTrustSetAnchorCertificates(trust, anchors as CFArray) == errSecSuccess
        && SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess
        && SecTrustEvaluateWithError(trust, &problem)
      if isTrusted { return completionHandler(.useCredential, URLCredential(trust: trust)) }
      // The session would only say that the request was cancelled.
      let reason = problem.map { CFErrorCopyDescription($0) as String } ?? "it cannot be checked"
      transfers[task.taskIdentifier]?.ending = .failed("the certificate of the server is not trusted: \(reason)")
      completionHandler(.cancelAuthenticationChallenge, nil)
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
      guard let transfer = transfers[dataTask.taskIdentifier], var reply = transfer.reply else { return }
      let room = HTTPReply.maximumLength - reply.body.count
      reply.body += data.prefix(room)
      reply.isCut = reply.isCut || data.count > room
      transfer.reply = reply
      if reply.isCut { dataTask.cancel() }
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics
    ) {
      guard let last = metrics.transactionMetrics.last, let transfer = transfers[task.taskIdentifier] else { return }
      transfer.isReused = last.isReusedConnection
      guard let response = last.response as? HTTPURLResponse else { return }
      // The session takes any text for an answer of HTTP 0.9 with status 200, so a wrong port would look like a
      // collector that takes everything.
      if last.networkProtocolName == "http/1.1", last.countOfResponseHeaderBytesReceived == 0 {
        transfer.isForeign = true
      } else if transfer.reply == nil {
        // The session keeps a short answer back until it has all of it, so only this knows the status when the
        // rest never comes.
        transfer.reply = HTTPReply(response, isCut: true)
      }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
      guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
      transfer.task = nil
      if transfer.isForeign {
        transfer.completion(.failed("the answer is not HTTP"))
      } else if var reply = transfer.reply, transfer.ending != .cancelled {
        reply.isCut = reply.isCut || error != nil
        transfer.completion(.reply(reply))
      } else if let ending = transfer.ending {
        transfer.completion(ending)
      } else if let error = error as NSError? {
        let code = error.domain == NSURLErrorDomain ? error.code : 0
        if code == NSURLErrorNetworkConnectionLost, transfer.isReused, !transfer.isRepeated {
          // The server closed a connection that nobody used, and this request came too late to know. The session
          // sends no POST again.
          transfer.isRepeated = true
          return transfer.request.isAllowed ? send(transfer) : transfer.completion(.cancelled)
        }
        // Only the end of the session cancels a request without an ending.
        transfer.completion(
          code == NSURLErrorCancelled
            ? .cancelled : .failed("\(error.localizedDescription) (\(error.domain) \(error.code))"))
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
