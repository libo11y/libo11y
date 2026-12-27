#include "CLibo11yCurl.h"

#if defined(__linux__)

#if defined(__has_include)
#if !__has_include(<curl/curl.h>)
#error "libo11y needs the libcurl headers: install libcurl4-openssl-dev (Debian, Ubuntu) or libcurl-devel (Fedora, Amazon Linux)"
#endif
#endif
#include <curl/curl.h>

static libo11y_curl_state_t state = LIBO11Y_CURL_FAILED;

// Runs when the binary is loaded, before the host starts a thread, because older versions of
// curl_global_init are not thread-safe. Nothing calls curl_global_cleanup: the host or
// FoundationNetworking may use the same libcurl.
__attribute__((constructor)) static void libo11y_curl_start(void) {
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

libo11y_curl_state_t libo11y_curl_state(void) { return state; }

#else

libo11y_curl_state_t libo11y_curl_state(void) { return LIBO11Y_CURL_UNUSED; }

#endif
