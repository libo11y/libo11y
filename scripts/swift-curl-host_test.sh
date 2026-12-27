#!/usr/bin/env bash
# swift-curl-host_test.sh: check that linking libo11y's libcurl target does
# not change a host that uses libcurl itself.
#
# Usage: swift-curl-host_test.sh   (Linux with clang and the libcurl headers)
#
# A C host starts libcurl with its own allocator, with and without the
# target linked. Its allocator must be called in both. A second host starts
# the target with one thread, which must work, and with two, which must work
# only for a libcurl that says it is thread-safe.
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
#include <pthread.h>
#include <stdio.h>
#include <unistd.h>
#ifndef CURL_VERSION_THREADSAFE
#define CURL_VERSION_THREADSAFE (1 << 30)
#endif

static void *wait_for_ever(void *unused) { for (;;) pause(); return unused; }

int main(int argc, char **argv) {
  (void)argv;
  int safe = (curl_version_info(CURLVERSION_NOW)->features & CURL_VERSION_THREADSAFE) != 0;
  pthread_t thread;
  if (argc > 1 && pthread_create(&thread, NULL, wait_for_ever, NULL) != 0) return 2;
  libo11y_curl_state_t want = argc > 1 && !safe ? LIBO11Y_CURL_TOO_LATE : LIBO11Y_CURL_READY;
  libo11y_curl_state_t got = libo11y_curl_start();
  if (argc == 1) printf("libcurl %s, thread-safe start: %s\n", curl_version_info(CURLVERSION_NOW)->version, safe ? "yes" : "no");
  return got == want && libo11y_curl_start() == want ? 0 : 1;
}
C
clang -Wall -Wextra -Werror -I"$target/include" "$tmp/start.c" "$target/curl.c" -lcurl -lpthread -o "$tmp/start"
"$tmp/start" || {
	echo "swift-curl-host_test: libcurl does not start in a process with one thread" >&2
	exit 1
}
"$tmp/start" threads || {
	echo "swift-curl-host_test: the wrong answer in a process with two threads" >&2
	exit 1
}
echo "swift-curl-host_test: ok"
