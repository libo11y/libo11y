#!/usr/bin/env bash
# swift-curl-host_test.sh: check that linking libo11y's libcurl target does
# not change a host that uses libcurl itself.
#
# Usage: swift-curl-host_test.sh   (Linux with clang and the libcurl headers)
#
# A C host starts libcurl with its own allocator, with and without the
# target linked. Its allocator must be called in both.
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
echo "swift-curl-host_test: ok"
