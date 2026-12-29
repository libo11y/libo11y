#ifndef CLIBO11Y_SIGNAL_H
#define CLIBO11Y_SIGNAL_H

#include <stdbool.h>

/// Makes the pipe on the first call. Returns the end to read, where each caught signal arrives as one byte with
/// its number, or -1.
int libo11y_signal_pipe(void);

/// Sends the next `signal` to the pipe. The one after it does again what it did until now.
bool libo11y_signal_catch(int signal);

/// Lets `signal` do again what it did before, unless the host has given it another handler since. Returns whether
/// it did.
bool libo11y_signal_release(int signal);

#endif
