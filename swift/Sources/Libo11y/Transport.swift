import CLibo11yCurl

/// Why this process cannot export, or nil when it can. Setup reports it as a typed error.
enum TransportProblem: Equatable {
  case curlFailed, blockingResolver, noTLS

  static let current: TransportProblem? =
    switch libo11y_curl_state() {
    case LIBO11Y_CURL_READY, LIBO11Y_CURL_UNUSED: nil
    case LIBO11Y_CURL_BLOCKING_RESOLVER: .blockingResolver
    case LIBO11Y_CURL_NO_TLS: .noTLS
    default: .curlFailed
    }
}
