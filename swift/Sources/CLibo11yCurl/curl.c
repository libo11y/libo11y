#include "CLibo11yCurl.h"

#if defined(__linux__)

#include <features.h>
#if !defined(__GLIBC__)
#error "libo11y does not support musl, which the fully static Linux SDK uses. Link the Swift runtime with --static-swift-stdlib instead."
#endif
#if defined(__has_include)
#if !__has_include(<curl/curl.h>)
#error "libo11y needs the libcurl headers: install libcurl4-openssl-dev (Debian, Ubuntu) or libcurl-devel (Fedora, Amazon Linux)"
#endif
#endif
#include <curl/curl.h>
#include <dirent.h>
#include <errno.h>
#include <pthread.h>
#include <stdbool.h>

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

#else

libo11y_curl_state_t libo11y_curl_start(void) { return LIBO11Y_CURL_UNUSED; }

#endif
