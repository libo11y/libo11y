#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "CLibo11yCurl.h"

#if defined(__linux__)

#include <features.h>
#if !defined(__has_feature)
#define __has_feature(name) 0
#endif
#if !defined(__GLIBC__)
#error "libo11y does not support musl, which the fully static Linux SDK uses. Link the Swift runtime with --static-swift-stdlib instead."
#endif
#if defined(__has_include)
#if !__has_include(<curl/curl.h>)
#error "libo11y needs the libcurl headers: install libcurl4-openssl-dev (Debian, Ubuntu) or libcurl-devel (Fedora, Amazon Linux)"
#endif
#endif
#include <ctype.h>
#include <curl/curl.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

// libcurl has this function from 7.86, and can start beside other threads from 7.84. A weak reference
// to it tells the two apart without a call into libcurl, which would not be safe yet: before the start
// even curl_version_info is not thread-safe.
#pragma weak curl_ws_meta
#if LIBCURL_VERSION_NUM < 0x075600
extern void curl_ws_meta(void);
#endif

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static libo11y_curl_state_t state = LIBO11Y_CURL_UNUSED;

// Whether this is the only thread. False when /proc does not say.
static bool alone(void) {
  DIR *tasks = opendir("/proc/self/task");
  if (tasks == NULL) {
    return false;
  }
  int count = 0;
  errno = 0;
  for (const struct dirent *task = readdir(tasks); task != NULL; task = readdir(tasks)) {
    count += task->d_name[0] != '.';
  }
  bool complete = errno == 0;
  closedir(tasks);
  return complete && count == 1;
}

// Nothing calls curl_global_cleanup, because the host or FoundationNetworking may use the same libcurl.
static libo11y_curl_state_t start(void) {
  if (&curl_ws_meta == NULL && !alone()) {
    return LIBO11Y_CURL_TOO_LATE;
  }
  if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) {
    return LIBO11Y_CURL_FAILED;
  }
  const curl_version_info_data *info = curl_version_info(CURLVERSION_NOW);
  if ((info->features & CURL_VERSION_ASYNCHDNS) == 0) {
    return LIBO11Y_CURL_BLOCKING_RESOLVER;
  }
  if ((info->features & CURL_VERSION_SSL) == 0) {
    return LIBO11Y_CURL_NO_TLS;
  }
  return LIBO11Y_CURL_READY;
}

libo11y_curl_state_t libo11y_curl_start(void) {
  pthread_mutex_lock(&lock);
  if (state == LIBO11Y_CURL_UNUSED) {
    state = start();
  }
  libo11y_curl_state_t result = state;
  pthread_mutex_unlock(&lock);
  return result;
}

// By its number, so a build with older headers also uses it in a newer library.
static CURLcode quit_quickly(CURL *easy) {
  return curl_easy_setopt(easy, (CURLoption)(CURLOPTTYPE_LONG + 322), 1L);
}

bool libo11y_curl_quits_quickly(void) {
  CURL *easy = curl_easy_init();
  if (easy == NULL) {
    return false;
  }
  bool result = quit_quickly(easy) == CURLE_OK;
  curl_easy_cleanup(easy);
  return result;
}

// The functions are found by name in the library that libcurl uses, because the headers of OpenSSL are no
// requirement of libo11y.
static bool can_read(const char *reader, const char *release, const uint8_t *bytes, size_t length) {
  void *(*read)(void **, const unsigned char **, long) = NULL;
  void (*free_object)(void *) = NULL;
  int (*mark)(void) = NULL;
  int (*forget)(void) = NULL;
  // POSIX says that this form works, which a cast between the types does not promise.
  *(void **)&read = dlsym(RTLD_DEFAULT, reader);
  *(void **)&free_object = dlsym(RTLD_DEFAULT, release);
  *(void **)&mark = dlsym(RTLD_DEFAULT, "ERR_set_mark");
  *(void **)&forget = dlsym(RTLD_DEFAULT, "ERR_pop_to_mark");
  if (read == NULL || free_object == NULL || mark == NULL || forget == NULL) {
    return true;
  }
  // The host may use OpenSSL on this thread, and must not find an error of ours.
  mark();
  void *object = read(NULL, &bytes, (long)length);
  forget();
  if (object == NULL) {
    return false;
  }
  free_object(object);
  return true;
}

bool libo11y_is_certificate(const uint8_t *bytes, size_t length) {
  return can_read("d2i_X509", "X509_free", bytes, length);
}

bool libo11y_is_private_key(const uint8_t *bytes, size_t length) {
  return can_read("d2i_AutoPrivateKey", "EVP_PKEY_free", bytes, length);
}

struct libo11y_curl_loop {
  CURLM *multi;
};

struct libo11y_curl_transfer {
  CURL *easy;
  struct curl_slist *headers;
  uint8_t *body;
  size_t body_length;
  size_t sent;
  bool (*is_allowed)(void *context);
  void *context;
  bool is_refused;
  bool has_proxy;
  uint8_t *reply;
  size_t reply_length;
  // Whether libo11y stopped the reply.
  bool is_stopped;
  bool has_retry_after;
  char retry_after[128];
  char problem[CURL_ERROR_SIZE];
};

#if LIBCURL_VERSION_NUM >= 0x075000
// Runs when there is a connection, right before the first byte of the request. Until then other transfers may have
// held this thread up.
static int before_request(void *context, char *remote, char *local, int remote_port, int local_port) {
  (void)remote, (void)local, (void)remote_port, (void)local_port;
  libo11y_curl_transfer_t *transfer = context;
  if (!transfer->is_allowed(transfer->context)) {
    transfer->is_refused = true;
    return CURL_PREREQFUNC_ABORT;
  }
  return CURL_PREREQFUNC_OK;
}
#endif

static size_t send_body(char *target, size_t size, size_t count, void *context) {
  libo11y_curl_transfer_t *transfer = context;
  if (!transfer->is_allowed(transfer->context)) {
    transfer->is_refused = true;
    return CURL_READFUNC_ABORT;
  }
  size_t left = transfer->body_length - transfer->sent;
  size_t length = size * count < left ? size * count : left;
  if (length > 0) {
    memcpy(target, transfer->body + transfer->sent, length);
  }
  transfer->sent += length;
  return length;
}

// libcurl goes back when a connection that it kept turns out to be closed.
static int seek_body(void *context, curl_off_t offset, int origin) {
  libo11y_curl_transfer_t *transfer = context;
  if (origin != SEEK_SET || offset < 0 || (size_t)offset > transfer->body_length) {
    return CURL_SEEKFUNC_FAIL;
  }
  transfer->sent = (size_t)offset;
  return CURL_SEEKFUNC_OK;
}

static size_t receive_body(char *bytes, size_t size, size_t count, void *context) {
  libo11y_curl_transfer_t *transfer = context;
  size_t length = size * count;
  size_t room = LIBO11Y_CURL_MAXIMUM_BODY - transfer->reply_length;
  size_t kept = length < room ? length : room;
  if (kept > 0) {
    uint8_t *reply = realloc(transfer->reply, transfer->reply_length + kept);
    if (reply != NULL) {
      transfer->reply = reply;
      memcpy(reply + transfer->reply_length, bytes, kept);
      transfer->reply_length += kept;
    } else {
      kept = 0;
    }
  }
  if (kept < length) {
    transfer->is_stopped = true;
  }
  return kept < length ? 0 : length;
}

static size_t receive_header(char *bytes, size_t size, size_t count, void *context) {
  static const char name[] = "retry-after:";
  libo11y_curl_transfer_t *transfer = context;
  size_t length = size * count;
  if (length >= 5 && memcmp(bytes, "HTTP/", 5) == 0) {
    // A status line begins the headers of another reply, after a 1xx.
    transfer->has_retry_after = false;
  } else if (length >= sizeof name - 1 && strncasecmp(bytes, name, sizeof name - 1) == 0) {
    const char *value = bytes + sizeof name - 1;
    size_t left = length - (sizeof name - 1);
    while (left > 0 && isspace((unsigned char)value[0])) {
      value++;
      left--;
    }
    while (left > 0 && isspace((unsigned char)value[left - 1])) {
      left--;
    }
    size_t digits = 0;
    while (digits < left && isdigit((unsigned char)value[digits])) {
      digits++;
    }
    bool is_number = digits == left;
    while (is_number && left > 1 && value[0] == '0') {
      value++;
      left--;
    }
    // Of a number that does not fit, the beginning is as good: it is longer than any wait. No date is as long.
    size_t room = sizeof transfer->retry_after - 1;
    size_t kept = left < room ? left : room;
    memcpy(transfer->retry_after, value, kept);
    transfer->retry_after[kept] = '\0';
    transfer->has_retry_after = is_number || left <= room;
  } else if (length <= 2) {
    long status = 0;
    curl_easy_getinfo(transfer->easy, CURLINFO_RESPONSE_CODE, &status);
    if (status >= 300 && status < 400) {
      // Nothing in the body of a redirect is of use.
      transfer->is_stopped = true;
      return 0;
    }
  }
  return length;
}

libo11y_curl_loop_t *libo11y_curl_loop_create(void) {
  libo11y_curl_loop_t *loop = malloc(sizeof *loop);
  if (loop == NULL) {
    return NULL;
  }
  loop->multi = curl_multi_init();
  if (loop->multi == NULL) {
    free(loop);
    return NULL;
  }
  return loop;
}

void libo11y_curl_loop_free(libo11y_curl_loop_t *loop) {
  curl_multi_cleanup(loop->multi);
  free(loop);
}

void libo11y_curl_wake(libo11y_curl_loop_t *loop) { curl_multi_wakeup(loop->multi); }

void libo11y_curl_wait(libo11y_curl_loop_t *loop) {
  if (curl_multi_poll(loop->multi, NULL, 0, 60000, NULL) != CURLM_OK) {
    // Without memory it returns at once, and this thread must not spin.
    nanosleep(&(struct timespec){.tv_nsec = 10000000}, NULL);
  }
}

static void free_transfer(libo11y_curl_transfer_t *transfer) {
  curl_easy_cleanup(transfer->easy);
  curl_slist_free_all(transfer->headers);
  free(transfer->body);
  free(transfer->reply);
  free(transfer);
}

static bool add_header(libo11y_curl_transfer_t *transfer, const char *line) {
  struct curl_slist *headers = curl_slist_append(transfer->headers, line);
  if (headers == NULL) {
    return false;
  }
  transfer->headers = headers;
  return true;
}

static bool configure(libo11y_curl_transfer_t *transfer, const libo11y_curl_request_t *request) {
  CURL *easy = transfer->easy;
  for (size_t index = 0; index < request->header_count; index++) {
    if (!add_header(transfer, request->headers[index])) {
      return false;
    }
  }
  // libcurl would wait for "100 Continue", which few collectors send.
  if (!add_header(transfer, "Expect:")) {
    return false;
  }
  bool ok = true;
#define SET(option, value) ok = curl_easy_setopt(easy, option, value) == CURLE_OK && ok
  SET(CURLOPT_ERRORBUFFER, transfer->problem);
  SET(CURLOPT_PRIVATE, transfer);
  SET(CURLOPT_URL, request->url);
  SET(CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_1_1);
  SET(CURLOPT_HTTPHEADER, transfer->headers);
  SET(CURLOPT_POST, 1L);
  SET(CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)transfer->body_length);
#if LIBCURL_VERSION_NUM >= 0x075000
  // A library that is older than its headers does not know it. There only the body is stopped.
  curl_easy_setopt(easy, CURLOPT_PREREQFUNCTION, before_request);
  curl_easy_setopt(easy, CURLOPT_PREREQDATA, transfer);
#endif
  SET(CURLOPT_READFUNCTION, send_body);
  SET(CURLOPT_READDATA, transfer);
  SET(CURLOPT_SEEKFUNCTION, seek_body);
  SET(CURLOPT_SEEKDATA, transfer);
  SET(CURLOPT_WRITEFUNCTION, receive_body);
  SET(CURLOPT_WRITEDATA, transfer);
  SET(CURLOPT_HEADERFUNCTION, receive_header);
  SET(CURLOPT_HEADERDATA, transfer);
  SET(CURLOPT_TIMEOUT_MS, request->timeout_ms);
  SET(CURLOPT_NOSIGNAL, 1L);
  SET(CURLOPT_FOLLOWLOCATION, 0L);
  // Asks for every encoding that libcurl can undo. The limit counts what comes out.
  SET(CURLOPT_ACCEPT_ENCODING, "");
  // Unset, both would come from the environment.
  SET(CURLOPT_PROXY, request->proxy != NULL ? request->proxy : "");
  SET(CURLOPT_NOPROXY, "");
  // The answer of a proxy to CONNECT is not the collector's.
  SET(CURLOPT_SUPPRESS_CONNECT_HEADERS, 1L);
  if (request->certificate_authority != NULL) {
    SET(CURLOPT_CAINFO, request->certificate_authority);
    // The directory of the system would still be trusted.
    SET(CURLOPT_CAPATH, NULL);
  }
  if (request->client_certificate != NULL) {
    SET(CURLOPT_SSLCERT, request->client_certificate);
    SET(CURLOPT_SSLKEY, request->client_key);
    // OpenSSL would ask for the password of a key on the terminal.
    SET(CURLOPT_KEYPASSWD, "");
  }
#undef SET
  quit_quickly(easy);
  return ok;
}

libo11y_curl_transfer_t *libo11y_curl_begin(libo11y_curl_loop_t *loop, const libo11y_curl_request_t *request) {
  libo11y_curl_transfer_t *transfer = calloc(1, sizeof *transfer);
  if (transfer == NULL) {
    return NULL;
  }
  transfer->is_allowed = request->is_allowed;
  transfer->context = request->context;
  transfer->body_length = request->body_length;
  // One byte more, because malloc(0) may return NULL.
  transfer->body = malloc(request->body_length + 1);
  transfer->has_proxy = request->proxy != NULL;
  transfer->easy = curl_easy_init();
  bool ok = transfer->body != NULL && transfer->easy != NULL;
  if (ok && request->body_length > 0) {
    memcpy(transfer->body, request->body, request->body_length);
  }
  if (!ok || !configure(transfer, request) || curl_multi_add_handle(loop->multi, transfer->easy) != CURLM_OK) {
    free_transfer(transfer);
    return NULL;
  }
  return transfer;
}

void libo11y_curl_free(libo11y_curl_loop_t *loop, libo11y_curl_transfer_t *transfer) {
  curl_multi_remove_handle(loop->multi, transfer->easy);
  free_transfer(transfer);
}

void libo11y_curl_perform(libo11y_curl_loop_t *loop) {
  int running = 0;
  curl_multi_perform(loop->multi, &running);
}

bool libo11y_curl_has_reply(libo11y_curl_transfer_t *transfer, libo11y_curl_result_t *result) {
  memset(result, 0, sizeof *result);
  // The status that arrived decides, whatever goes wrong after it. A 1xx is not the final one.
  curl_easy_getinfo(transfer->easy, CURLINFO_RESPONSE_CODE, &result->status);
  if (result->status < 200) {
    return false;
  }
  result->ending = LIBO11Y_CURL_REPLY;
  result->body = transfer->reply;
  result->body_length = transfer->reply_length;
  result->is_cut = true;
  result->retry_after = transfer->has_retry_after ? transfer->retry_after : NULL;
  return true;
}

void *libo11y_curl_next_ended(libo11y_curl_loop_t *loop, libo11y_curl_result_t *result) {
  int left = 0;
  const CURLMsg *message = NULL;
  do {
    message = curl_multi_info_read(loop->multi, &left);
    if (message == NULL) {
      return NULL;
    }
  } while (message->msg != CURLMSG_DONE);
  CURLcode code = message->data.result;
  libo11y_curl_transfer_t *transfer = NULL;
  curl_easy_getinfo(message->easy_handle, CURLINFO_PRIVATE, (char **)&transfer);
  if (transfer == NULL) {
    return NULL;
  }
  if (libo11y_curl_has_reply(transfer, result)) {
    result->is_cut = code != CURLE_OK || transfer->is_stopped;
  } else if (transfer->is_refused) {
    result->ending = LIBO11Y_CURL_REFUSED;
  } else {
    result->ending = code == CURLE_OPERATION_TIMEDOUT ? LIBO11Y_CURL_TIMED_OUT : LIBO11Y_CURL_NO_REPLY;
  }
  // The longer text can show the address of the proxy, whole or in part, and with it a password.
  result->problem =
      transfer->problem[0] == '\0' || transfer->has_proxy ? curl_easy_strerror(code) : transfer->problem;
  return transfer->context;
}

void libo11y_prepare_thread(void) {
  sigset_t signals;
  sigfillset(&signals);
  pthread_sigmask(SIG_BLOCK, &signals, NULL);
  pthread_setname_np(pthread_self(), "libo11y-export");
}

// Thread Sanitizer does not know the newer call as a join, and stops when the thread's ID is used again.
#if __GLIBC_PREREQ(2, 31) && !__has_feature(thread_sanitizer)
#define JOINS_BY_MONOTONIC_CLOCK 1
#else
#define JOINS_BY_MONOTONIC_CLOCK 0
#endif

bool libo11y_join(pthread_t thread, uint64_t nanoseconds) {
#if JOINS_BY_MONOTONIC_CLOCK
  const clockid_t clock = CLOCK_MONOTONIC;
#else
  const clockid_t clock = CLOCK_REALTIME;
#endif
  struct timespec end;
  clock_gettime(clock, &end);
  uint64_t rest = nanoseconds % 1000000000 + (uint64_t)end.tv_nsec;
  end.tv_sec += (time_t)(nanoseconds / 1000000000 + rest / 1000000000);
  end.tv_nsec = (long)(rest % 1000000000);
#if JOINS_BY_MONOTONIC_CLOCK
  return pthread_clockjoin_np(thread, NULL, clock, &end) == 0;
#else
  return pthread_timedjoin_np(thread, NULL, &end) == 0;
#endif
}

#else

libo11y_curl_state_t libo11y_curl_start(void) { return LIBO11Y_CURL_UNUSED; }

#endif
