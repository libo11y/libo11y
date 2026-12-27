#include "CLibo11yStart.h"

#if defined(__APPLE__)
#include <TargetConditionals.h>
#endif

static libo11y_prewarm_t prewarm = LIBO11Y_PREWARM_UNKNOWN;

#if defined(__APPLE__) && TARGET_OS_IOS
#include <stdlib.h>
#include <string.h>

// Runs when the binary is loaded, before main. iOS removes ActivePrewarm later in the launch.
__attribute__((constructor)) static void libo11y_read_prewarm(void) {
  const char *value = getenv("ActivePrewarm");
  prewarm = value != NULL && strcmp(value, "1") == 0 ? LIBO11Y_PREWARM_YES : LIBO11Y_PREWARM_NO;
}
#endif

libo11y_prewarm_t libo11y_prewarm(void) { return prewarm; }
