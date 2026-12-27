import CLibo11yCurl

/// Why this process cannot export. Setup reports it as a typed error.
enum TransportProblem: Equatable {
  case curlFailed, blockingResolver, noTLS, startedTooLate

  /// Starts what the exporters need, once for the process, and returns nil when they can run.
  static func start() -> TransportProblem? {
    switch libo11y_curl_start() {
    case LIBO11Y_CURL_READY, LIBO11Y_CURL_UNUSED: nil
    case LIBO11Y_CURL_BLOCKING_RESOLVER: .blockingResolver
    case LIBO11Y_CURL_NO_TLS: .noTLS
    case LIBO11Y_CURL_TOO_LATE: .startedTooLate
    default: .curlFailed
    }
  }
}
