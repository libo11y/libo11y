#include "CLibo11yStart.h"

#include <stddef.h>
#include <string.h>

#if defined(__APPLE__)
#include <TargetConditionals.h>
#endif

static libo11y_prewarm_t prewarm = LIBO11Y_PREWARM_UNKNOWN;

libo11y_prewarm_t libo11y_parse_prewarm(const char *value) {
  if (value == NULL) {
    return LIBO11Y_PREWARM_NO;
  }
  return strcmp(value, "1") == 0 ? LIBO11Y_PREWARM_YES : LIBO11Y_PREWARM_UNKNOWN;
}

#if defined(__APPLE__) && TARGET_OS_IOS
#include <stdlib.h>

__attribute__((constructor)) static void libo11y_read_prewarm(void) {
  prewarm = libo11y_parse_prewarm(getenv("ActivePrewarm"));
}
#endif

libo11y_prewarm_t libo11y_prewarm(void) { return prewarm; }
