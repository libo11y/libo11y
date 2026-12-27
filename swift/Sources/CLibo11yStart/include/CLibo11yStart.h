#ifndef CLIBO11Y_START_H
#define CLIBO11Y_START_H

/// Whether iOS prewarmed this process.
typedef enum {
  /// This platform does not prewarm, or the variable had a value that libo11y does not know.
  LIBO11Y_PREWARM_UNKNOWN = 0,
  LIBO11Y_PREWARM_NO = 1,
  LIBO11Y_PREWARM_YES = 2,
} libo11y_prewarm_t;

/// What a value of ActivePrewarm means. iOS sets it to "1" for a prewarmed process and leaves it out
/// for any other, so NULL is no.
libo11y_prewarm_t libo11y_parse_prewarm(const char *value);

/// The answer for this process, read when the binary was loaded, because iOS removes the variable
/// later in the launch. Calling this also keeps the linker from dropping the code that reads it.
libo11y_prewarm_t libo11y_prewarm(void);

#endif
