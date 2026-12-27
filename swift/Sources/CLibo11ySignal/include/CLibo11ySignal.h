#ifndef CLIBO11Y_SIGNAL_H
#define CLIBO11Y_SIGNAL_H

#include <signal.h>
#include <stdbool.h>

/// Makes the pipe on the first call. Returns the end to read, where each caught signal arrives as one byte with
/// its number, or -1.
int libo11y_signal_pipe(void);

/// Sends `signal` to the pipe from now on, and writes to `before` what it did until then.
bool libo11y_signal_catch(int signal, struct sigaction *before);

#endif
