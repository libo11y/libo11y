#if canImport(Darwin)
  import Foundation
  import Libo11y

  /// Application callbacks run on the session's serial delegate queue. The application
  /// can change or refuse a redirect without being given the underlying URLSession.
  public protocol HTTPClientDelegate: Sendable {
    func challenge(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)
    func redirect(_ request: URLRequest, after response: HTTPURLResponse) -> URLRequest?
    func didSend(_ bytes: Int64, of total: Int64, for request: URLRequest)
    func didReceive(_ bytes: Int64, of total: Int64, for request: URLRequest)
    func didCollect(_ metrics: URLSessionTaskMetrics, for request: URLRequest)
  }

  extension HTTPClientDelegate {
    public func challenge(_ challenge: URLAuthenticationChallenge) -> (
      URLSession.AuthChallengeDisposition, URLCredential?
    ) {
      (.performDefaultHandling, nil)
    }
    public func redirect(_ request: URLRequest, after response: HTTPURLResponse) -> URLRequest? { request }
    public func didSend(_ bytes: Int64, of total: Int64, for request: URLRequest) {}
    public func didReceive(_ bytes: Int64, of total: Int64, for request: URLRequest) {}
    public func didCollect(_ metrics: URLSessionTaskMetrics, for request: URLRequest) {}
  }

  extension Telemetry {
    /// Creates a session for application requests. Call invalidate to cancel its tasks
    /// and prevent further use. Shutting down telemetry only turns off instrumentation.
    public func httpClient(
      configuration: URLSessionConfiguration = .default, delegate: (any HTTPClientDelegate)? = nil,
      propagate: (@Sendable (URL) -> Bool)? = nil, ignore: @escaping @Sendable (URL) -> Bool = { _ in false },
      allowedQueryParameters: Set<String>? = nil
    ) throws(HTTPSession.Failure) -> HTTPSession {
      let client = HTTPClient(
        self, propagate: propagate, ignore: ignore, allowedQueryParameters: allowedQueryParameters)
      return try HTTPSession(client, configuration, delegate)
    }
  }

  public final class HTTPSession: Sendable {
    @nonexhaustive
    public enum Failure: Error, Equatable {
      case backgroundConfiguration
      case invalidConfiguration
      case invalidated
    }

    private struct State: Sendable {
      let client: HTTPClient
      let delegate: Delegate
      let session: URLSession
    }
    private let state: Lock<State?>

    fileprivate init(
      _ client: HTTPClient, _ configuration: URLSessionConfiguration, _ callbacks: (any HTTPClientDelegate)?
    )
      throws(Failure)
    {
      guard configuration.identifier == nil else { throw .backgroundConfiguration }
      guard let copy = configuration.copy() as? URLSessionConfiguration else { throw .invalidConfiguration }
      let fields = client.telemetry.propagationFields
      copy.httpAdditionalHeaders = copy.httpAdditionalHeaders?.filter {
        !fields.contains(String(describing: $0.key).lowercased())
      }
      let delegate = Delegate(callbacks)
      let session = URLSession(configuration: copy, delegate: delegate, delegateQueue: nil)
      state = Lock(State(client: client, delegate: delegate, session: session))
    }

    deinit { invalidate() }

    public func invalidate() {
      // Callbacks may own this wrapper. Release our references outside the lock.
      // URLSession retains the delegate until outstanding tasks have completed.
      let previous = state.withLock { $0.take() }
      previous?.session.invalidateAndCancel()
    }

    public func data(for request: URLRequest) async throws -> (Data, URLResponse) {
      let result = try await run(request) { $0.dataTask(with: $1) }
      return (result.data, result.response)
    }

    public func upload(for request: URLRequest, from body: Data) async throws -> (Data, URLResponse) {
      let result = try await run(request) { $0.uploadTask(with: $1, from: body) }
      return (result.data, result.response)
    }

    /// The caller owns the returned temporary file and must move or delete it.
    public func download(for request: URLRequest) async throws -> (URL, URLResponse) {
      let result = try await run(request) { $0.downloadTask(with: $1) }
      guard let file = result.file else { throw URLError(.cannotCreateFile) }
      return (file, result.response)
    }

    private func run(_ request: URLRequest, make: (URLSession, URLRequest) -> URLSessionTask) async throws -> Reply {
      try Task.checkCancellation()
      guard let client = state.withLock({ $0?.client }) else { throw Failure.invalidated }
      guard let url = request.url else { throw URLError(.badURL) }
      let scope = client.begin(
        method: request.httpMethod ?? "GET", url: url, headers: request.allHTTPHeaderFields ?? [:])
      let headers = scope.prepareHeaders()
      let active = Lock<URLSessionTask?>(nil)
      let cancelled = Lock(false)
      return try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
          let started = state.withLock { state in
            guard let state else { return false }
            var prepared = request
            prepared.replaceHeaders(with: headers())
            let task = make(state.session, prepared)
            state.delegate.register(task, Transfer(request, scope, cancelled, continuation))
            active.withLock { $0 = task }
            if cancelled.withLock({ $0 }) { task.cancel() } else { task.resume() }
            return true
          }
          if !started {
            scope.end(error: Failure.invalidated)
            continuation.resume(throwing: Failure.invalidated)
          }
        }
      } onCancel: {
        cancelled.withLock { $0 = true }
        active.withLock { $0 }?.cancel()
      }
    }
  }

  private extension URLRequest {
    /// On Darwin assigning allHTTPHeaderFields merges the dictionary into the request.
    /// Explicitly clear fields the current hop must no longer carry.
    mutating func replaceHeaders(with headers: [String: String]) {
      for name in (allHTTPHeaderFields ?? [:]).keys where headers[name] == nil {
        setValue(nil, forHTTPHeaderField: name)
      }
      allHTTPHeaderFields = headers
    }
  }

  private struct Reply: Sendable {
    let data: Data
    let file: URL?
    let response: URLResponse
  }

  /// All mutable state belongs to the serial delegate queue after registration.
  private final class Transfer: @unchecked Sendable {
    let request: URLRequest
    let scope: HTTPClient.Scope
    let cancelled: Lock<Bool>
    let completion: CheckedContinuation<Reply, any Error>
    var data = Data()
    var file: URL?
    var fileError: (any Error)?

    init(
      _ request: URLRequest, _ scope: HTTPClient.Scope, _ cancelled: Lock<Bool>,
      _ completion: CheckedContinuation<Reply, any Error>
    ) {
      self.request = request
      self.scope = scope
      self.cancelled = cancelled
      self.completion = completion
    }

    func finish(_ response: URLResponse?, _ error: (any Error)?) {
      let failure = error ?? fileError ?? (response == nil ? URLError(.badServerResponse) : nil)
      // Invalidation and authentication can also cancel a task. Only caller cancellation
      // changes the classification. The caller still gets the original URL loading error.
      let taskError = error as NSError?
      let intentional =
        cancelled.withLock { $0 } && taskError?.domain == NSURLErrorDomain && taskError?.code == NSURLErrorCancelled
      scope.end(status: (response as? HTTPURLResponse)?.statusCode, error: intentional ? CancellationError() : failure)
      if let response, failure == nil {
        completion.resume(returning: Reply(data: data, file: file, response: response))
      } else {
        if let file { try? FileManager.default.removeItem(at: file) }
        completion.resume(throwing: failure ?? URLError(.badServerResponse))
      }
    }
  }

  private final class Delegate: NSObject, URLSessionDataDelegate, URLSessionDownloadDelegate {
    private let callbacks: (any HTTPClientDelegate)?
    private let transfers = Lock<[Int: Transfer]>([:])

    init(_ callbacks: (any HTTPClientDelegate)?) { self.callbacks = callbacks }

    func register(_ task: URLSessionTask, _ transfer: Transfer) {
      transfers.withLock { $0[task.taskIdentifier] = transfer }
    }

    private func transfer(_ task: URLSessionTask) -> Transfer? {
      transfers.withLock { $0[task.taskIdentifier] }
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
      completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
      guard let transfer = transfer(task) else { return completionHandler(.performDefaultHandling, nil) }
      let choice = transfer.scope.withContext { callbacks?.challenge(challenge) ?? (.performDefaultHandling, nil) }
      completionHandler(choice.0, choice.1)
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
      guard let transfer = transfer(task) else { return completionHandler(nil) }
      let proposed = transfer.scope.withContext { callbacks.map { $0.redirect(request, after: response) } ?? request }
      guard var next = proposed, let url = next.url else { return completionHandler(nil) }
      let headers = transfer.scope.redirect(to: url, headers: next.allHTTPHeaderFields ?? [:])
      next.replaceHeaders(with: headers)
      completionHandler(next)
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
      totalBytesSent: Int64, totalBytesExpectedToSend: Int64
    ) {
      if let transfer = transfer(task) {
        transfer.scope.withContext {
          callbacks?.didSend(totalBytesSent, of: totalBytesExpectedToSend, for: transfer.request)
        }
      }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      guard let transfer = transfer(dataTask) else { return }
      transfer.data.append(data)
      transfer.scope.withContext {
        callbacks?.didReceive(
          Int64(transfer.data.count), of: dataTask.countOfBytesExpectedToReceive, for: transfer.request)
      }
    }

    func urlSession(
      _ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
      totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64
    ) {
      if let transfer = transfer(downloadTask) {
        transfer.scope.withContext {
          callbacks?.didReceive(totalBytesWritten, of: totalBytesExpectedToWrite, for: transfer.request)
        }
      }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
      guard let transfer = transfer(downloadTask) else { return }
      let destination = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      do {
        try FileManager.default.moveItem(at: location, to: destination)
        transfer.file = destination
      } catch { transfer.fileError = error }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
      if let transfer = transfer(task) {
        transfer.scope.withContext { callbacks?.didCollect(metrics, for: transfer.request) }
      }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
      let transfer = transfers.withLock { $0.removeValue(forKey: task.taskIdentifier) }
      transfer?.finish(task.response, error)
    }
  }
#endif
