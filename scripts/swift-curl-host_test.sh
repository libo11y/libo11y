#!/usr/bin/env bash
# swift-curl-host_test.sh: check that linking libo11y's libcurl target does
# not change a host that uses libcurl itself.
#
# Usage: swift-curl-host_test.sh   (Linux with clang and the libcurl headers)
#
# A C host starts libcurl with its own allocator, with and without the
# target linked. Its allocator must be called in both. A second host starts
# the target with one thread, which must work, and with two, which must work
# only for a libcurl that says it is thread-safe, also when the list of
# threads cannot be read to its end. libo11y must not call libcurl before it
# starts it.
set -euo pipefail

target="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/swift/Sources/CLibo11yCurl"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
cat >"$tmp/host.c" <<'C'
#include <curl/curl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int calls;
static void *take(size_t n) { calls++; return malloc(n); }
static void *zero(size_t n, size_t size) { calls++; return calloc(n, size); }

int main(void) {
  if (curl_global_init_mem(CURL_GLOBAL_DEFAULT, take, free, realloc, strdup, zero) != CURLE_OK) return 2;
  CURL *handle = curl_easy_init();
  if (handle == NULL) return 2;
  curl_easy_cleanup(handle);
  printf("%d\n", calls);
  return calls > 0 ? 0 : 1;
}
C
clang "$tmp/host.c" -lcurl -o "$tmp/alone"
clang -Wall -Wextra -Werror -I"$target/include" "$tmp/host.c" "$target/curl.c" -lcurl -o "$tmp/linked"
"$tmp/alone" >/dev/null || {
	echo "swift-curl-host_test: the host does not work on its own" >&2
	exit 1
}
"$tmp/linked" >/dev/null || {
	echo "swift-curl-host_test: linking libo11y took over the host's libcurl allocator" >&2
	exit 1
}
cat >"$tmp/start.c" <<'C'
#include "CLibo11yCurl.h"
#include <curl/curl.h>
#include <dirent.h>
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#ifndef CURL_VERSION_THREADSAFE
#define CURL_VERSION_THREADSAFE (1 << 30)
#endif

// The linker sends the target's calls here.
CURLcode __real_curl_global_init(long flags);
curl_version_info_data *__real_curl_version_info(CURLversion version);
struct dirent *__real_readdir(DIR *directory);
static int started, asked_too_early, fail_after = -1;
CURLcode __wrap_curl_global_init(long flags) { started++; return __real_curl_global_init(flags); }
curl_version_info_data *__wrap_curl_version_info(CURLversion version) {
  asked_too_early |= !started;
  return __real_curl_version_info(version);
}
struct dirent *__wrap_readdir(DIR *directory) {
  if (fail_after-- == 0) { errno = EIO; return NULL; }
  return __real_readdir(directory);
}

static void *wait_for_ever(void *unused) { for (;;) pause(); return unused; }

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "alone";
  const curl_version_info_data *info = __real_curl_version_info(CURLVERSION_NOW);
  int safe = (info->features & CURL_VERSION_THREADSAFE) != 0;
  pthread_t thread;
  if (strcmp(mode, "alone") != 0 && pthread_create(&thread, NULL, wait_for_ever, NULL) != 0) return 2;
  // "unreadable" stops the list of threads after ".", ".." and the first thread.
  if (strcmp(mode, "unreadable") == 0) fail_after = 3;
  int too_late = strcmp(mode, "alone") != 0 && !safe;
  libo11y_curl_state_t want = too_late ? LIBO11Y_CURL_TOO_LATE : LIBO11Y_CURL_READY;
  libo11y_curl_state_t got = libo11y_curl_start();
  if (argc == 1) printf("libcurl %s, thread-safe start: %s\n", info->version, safe ? "yes" : "no");
  return got == want && libo11y_curl_start() == want && started == !too_late && !asked_too_early ? 0 : 1;
}
C
clang -Wall -Wextra -Werror -I"$target/include" "$tmp/start.c" "$target/curl.c" -lcurl -lpthread \
	-Wl,--wrap=curl_global_init,--wrap=curl_version_info,--wrap=readdir -o "$tmp/start"
"$tmp/start" || {
	echo "swift-curl-host_test: libcurl does not start in a process with one thread" >&2
	exit 1
}
for mode in threads unreadable; do
	"$tmp/start" "$mode" || {
		echo "swift-curl-host_test: the wrong answer in a process with two threads ($mode)" >&2
		exit 1
	}
done
echo "swift-curl-host_test: ok"
