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
#include <pthread.h>
#include <stdbool.h>

// The headers of libcurl before 7.84 do not have it.
#ifndef CURL_VERSION_THREADSAFE
#define CURL_VERSION_THREADSAFE (1 << 30)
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
  for (const struct dirent *task = readdir(tasks); task != NULL; task = readdir(tasks)) {
    count += task->d_name[0] != '.';
  }
  closedir(tasks);
  return count == 1;
}

// Nothing calls curl_global_cleanup, because the host or FoundationNetworking may use the same libcurl.
static libo11y_curl_state_t start(void) {
  const curl_version_info_data *info = curl_version_info(CURLVERSION_NOW);
  if ((info->features & CURL_VERSION_ASYNCHDNS) == 0) {
    return LIBO11Y_CURL_BLOCKING_RESOLVER;
  }
  if ((info->features & CURL_VERSION_SSL) == 0) {
    return LIBO11Y_CURL_NO_TLS;
  }
  if ((info->features & CURL_VERSION_THREADSAFE) == 0 && !alone()) {
    return LIBO11Y_CURL_TOO_LATE;
  }
  return curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK ? LIBO11Y_CURL_READY : LIBO11Y_CURL_FAILED;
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
