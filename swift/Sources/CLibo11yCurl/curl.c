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
#include <pthread.h>

static pthread_once_t once = PTHREAD_ONCE_INIT;
static libo11y_curl_state_t state = LIBO11Y_CURL_FAILED;

// Nothing calls curl_global_cleanup, because the host or FoundationNetworking may use the same libcurl.
static void start(void) {
  if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) {
    return;
  }
  const curl_version_info_data *info = curl_version_info(CURLVERSION_NOW);
  if ((info->features & CURL_VERSION_ASYNCHDNS) == 0) {
    state = LIBO11Y_CURL_BLOCKING_RESOLVER;
  } else if ((info->features & CURL_VERSION_SSL) == 0) {
    state = LIBO11Y_CURL_NO_TLS;
  } else {
    state = LIBO11Y_CURL_READY;
  }
}

libo11y_curl_state_t libo11y_curl_start(void) {
  pthread_once(&once, start);
  return state;
}

#else

libo11y_curl_state_t libo11y_curl_start(void) { return LIBO11Y_CURL_UNUSED; }

#endif
