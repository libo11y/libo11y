#include "CLibo11yTestStart.h"

#include "CLibo11yCurl.h"

static int state;

// The test runner has threads before the first test, and an old libcurl must start before them.
__attribute__((constructor)) static void start(void) { state = (int)libo11y_curl_start(); }

int libo11y_test_start_state(void) { return state; }
