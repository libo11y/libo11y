#ifndef CLIBO11Y_START_H
#define CLIBO11Y_START_H

/// Whether iOS prewarmed this process, read before iOS removes the variable that says so.
typedef enum {
  /// The process has not been read, or this platform does not prewarm.
  LIBO11Y_PREWARM_UNKNOWN = 0,
  LIBO11Y_PREWARM_NO = 1,
  LIBO11Y_PREWARM_YES = 2,
} libo11y_prewarm_t;

/// Calling this also keeps the linker from dropping the constructor that reads the variable.
libo11y_prewarm_t libo11y_prewarm(void);

#endif
