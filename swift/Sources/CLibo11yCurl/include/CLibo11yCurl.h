#ifndef CLIBO11Y_CURL_H
#define CLIBO11Y_CURL_H

/// What the libcurl that this process loaded can do for the exporters.
typedef enum {
  /// This platform exports with URLSession.
  LIBO11Y_CURL_UNUSED = 0,
  LIBO11Y_CURL_READY = 1,
  /// curl_global_init failed.
  LIBO11Y_CURL_FAILED = 2,
  /// Its resolver blocks, so a name lookup could not be cancelled or timed out.
  LIBO11Y_CURL_BLOCKING_RESOLVER = 3,
  /// It has no TLS.
  LIBO11Y_CURL_NO_TLS = 4,
  /// This libcurl must start before the process has a second thread, and it has one.
  LIBO11Y_CURL_TOO_LATE = 5,
} libo11y_curl_state_t;

/// Starts libcurl on the first call and says whether it can be used. Setup makes that call, never a
/// constructor: a host that links libo11y may start libcurl itself, with its own allocator, and
/// must not find it started already.
///
/// A libcurl without CURL_VERSION_THREADSAFE, such as those of Ubuntu 22.04 and RHEL 9, may start only
/// while the process has one thread. Later than that this returns LIBO11Y_CURL_TOO_LATE and leaves
/// libcurl alone. An application there makes this call first in main.
libo11y_curl_state_t libo11y_curl_start(void);

#endif
