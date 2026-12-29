import Dispatch

/// One POST to a collector.
struct HTTPRequest: Sendable {
  let url: String
  let headers: [ExporterConfiguration.Header]
  let body: [UInt8]
  let certificateAuthority: String?
  let clientCertificate: ExporterConfiguration.ClientCertificate?
  let proxy: String?
  /// When the request ends, whatever it does then.
  let deadline: DispatchTime
  /// Asked before the request starts and while it is sent. When it is false the request is cancelled.
  let mayGoOn: @Sendable () -> Bool

  /// How it ends now when it may not start or go on, or nil when it may.
  var refusal: HTTPOutcome? {
    if !mayGoOn() { return .cancelled }
    return deadline <= .now() ? .timedOut("there was no time left") : nil
  }
}

/// How a request ended.
enum HTTPOutcome: Sendable, Equatable {
  /// The collector gave its final status. That decides, also when the connection was lost after it.
  case reply(HTTPReply)
  /// There was no status. The text says why.
  case failed(String)
  /// There was no status by the deadline. The text says what the request was waiting for.
  case timedOut(String)
  case cancelled
}

struct HTTPReply: Sendable, Equatable {
  /// How much of a body is kept. A longer one is not read to its end.
  static let maximumLength = 65_536

  let status: Int
  var retryAfter: String?
  var body: [UInt8] = []
  /// Whether `body` lacks its end.
  var isCut = false
}

/// Sends requests for the exporters. It never follows a redirect, keeps no cookies and stores nothing.
protocol HTTPTransport: Sendable {
  /// Calls `completion` once, on a thread that must not be held up. Returns what cancels the request.
  func send(_ request: HTTPRequest, completion: @escaping @Sendable (HTTPOutcome) -> Void) -> @Sendable () -> Void

  /// Cancels every request, and lets no other one start. Calls `completion` when nothing of the transport runs
  /// any more, or with false at `deadline`, on any thread.
  func stop(by deadline: DispatchTime, completion: @escaping @Sendable (_ hasEnded: Bool) -> Void)
}
