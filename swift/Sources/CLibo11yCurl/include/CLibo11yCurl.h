#ifndef CLIBO11Y_CURL_H
#define CLIBO11Y_CURL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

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
/// A libcurl before 7.86, such as those of Ubuntu 22.04 and RHEL 9, may start only while the process has
/// one thread. Later than that this returns LIBO11Y_CURL_TOO_LATE and makes no call into libcurl. An application there makes this call first in main.
libo11y_curl_state_t libo11y_curl_start(void);

#if defined(__linux__)

#include <pthread.h>

/// Whether libcurl can leave a name lookup behind (CURLOPT_QUICK_EXIT, from 7.87). An older one waits for a
/// DNS server that does not answer when a request ends. Call it after libo11y_curl_start.
bool libo11y_curl_quits_quickly(void);

/// Whether the OpenSSL of libcurl can read `bytes`, in DER form, as a certificate or as a key. True when there is
/// no OpenSSL to ask.
bool libo11y_is_certificate(const uint8_t *bytes, size_t length);
bool libo11y_is_private_key(const uint8_t *bytes, size_t length);

/// Many requests at once on one thread. Only libo11y_curl_wake may be called from another one.
typedef struct libo11y_curl_loop libo11y_curl_loop_t;

/// One request and its reply.
typedef struct libo11y_curl_transfer libo11y_curl_transfer_t;

typedef struct {
  const char *url;
  /// Lines such as "name: value".
  const char *const *headers;
  size_t header_count;
  const uint8_t *body;
  size_t body_length;
  /// The files of the certificates, or NULL.
  const char *certificate_authority;
  const char *client_certificate;
  const char *client_key;
  /// NULL for none. The variables of the environment are never used.
  const char *proxy;
  long timeout_ms;
  /// Asked before the request, from libcurl 7.80 on, and before each part of its body. When it is false the transfer ends.
  bool (*is_allowed)(void *context);
  void *context;
} libo11y_curl_request_t;

typedef enum {
  /// The server gave its final status.
  LIBO11Y_CURL_REPLY = 0,
  LIBO11Y_CURL_NO_REPLY = 1,
  LIBO11Y_CURL_TIMED_OUT = 2,
  /// is_allowed said no.
  LIBO11Y_CURL_REFUSED = 3,
} libo11y_curl_ending_t;

/// How a transfer ended. The pointers live as long as it does.
typedef struct {
  libo11y_curl_ending_t ending;
  long status;
  const uint8_t *body;
  size_t body_length;
  /// Whether the body lacks its end.
  bool is_cut;
  /// The value of Retry-After, or NULL.
  const char *retry_after;
  /// Why there is no reply. It names no password.
  const char *problem;
} libo11y_curl_result_t;

/// The most of a body that is kept. The rest is not read.
#define LIBO11Y_CURL_MAXIMUM_BODY 65536

/// Returns NULL without memory.
libo11y_curl_loop_t *libo11y_curl_loop_create(void);
/// Every transfer must be freed before.
void libo11y_curl_loop_free(libo11y_curl_loop_t *loop);
/// Ends a wait that runs or the next one.
void libo11y_curl_wake(libo11y_curl_loop_t *loop);
/// Waits until there is something to do.
void libo11y_curl_wait(libo11y_curl_loop_t *loop);
/// Starts a transfer and copies all of `request` but its context. Returns NULL when libcurl refuses it.
libo11y_curl_transfer_t *libo11y_curl_begin(libo11y_curl_loop_t *loop, const libo11y_curl_request_t *request);
/// Moves every transfer on.
void libo11y_curl_perform(libo11y_curl_loop_t *loop);
/// Returns the context of a transfer that has ended and how it ended, or NULL when there is no other one.
void *libo11y_curl_next_ended(libo11y_curl_loop_t *loop, libo11y_curl_result_t *result);
/// Whether the server has given its final status. Then `result` says what there is of its reply.
bool libo11y_curl_has_reply(libo11y_curl_transfer_t *transfer, libo11y_curl_result_t *result);
/// Ends a transfer, whatever it does.
void libo11y_curl_free(libo11y_curl_loop_t *loop, libo11y_curl_transfer_t *transfer);

/// Names this thread, and leaves every signal to the threads of the host. A closed connection would otherwise
/// send SIGPIPE here.
void libo11y_prepare_thread(void);
/// Joins `thread`, and waits at most this long. Whether it has ended.
bool libo11y_join(pthread_t thread, uint64_t nanoseconds);

#endif

#endif
