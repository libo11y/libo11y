#include "CLibo11ySignal.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <string.h>
#include <unistd.h>

static pthread_once_t once = PTHREAD_ONCE_INIT;
static int ends[2] = {-1, -1};
static pid_t owner;
// What each signal did before. An entry is written before the handler for it is set.
static struct sigaction before_catch[NSIG];

static void prepare(void) {
  int made[2];
  if (pipe(made) != 0) {
    return;
  }
  for (int index = 0; index < 2; index++) {
    fcntl(made[index], F_SETFD, FD_CLOEXEC);
    fcntl(made[index], F_SETFL, O_NONBLOCK);
  }
  owner = getpid();
  ends[0] = made[0];
  ends[1] = made[1];
}

int libo11y_signal_pipe(void) {
  pthread_once(&once, prepare);
  return ends[0];
}

// This interrupts a thread anywhere, so it calls only what POSIX allows in a signal handler.
static void notify(int signal) {
  int saved = errno;
  // The next signal does again what it did before, however busy the process is. A handler that the host has set
  // since, and that calls this one, stays.
  bool is_released = libo11y_signal_release(signal);
  if (getpid() != owner) {
    // A forked child has the same pipe, and its signals are not the parent's. This one comes again after this
    // handler has returned.
    if (is_released) {
      raise(signal);
    }
  } else {
    unsigned char number = (unsigned char)signal;
    ssize_t written = write(ends[1], &number, 1);
    (void)written;
  }
  errno = saved;
}

bool libo11y_signal_catch(int signal) {
  if (signal <= 0 || signal >= NSIG) {
    return false;
  }
  struct sigaction action;
  if (sigaction(signal, NULL, &action) != 0) {
    return false;
  }
  // Nobody took the last one back, so it is still in place.
  if (action.sa_handler == notify) {
    return true;
  }
  before_catch[signal] = action;
  memset(&action, 0, sizeof action);
  // Unlike an ignored signal, a program that this one starts does not inherit it.
  action.sa_handler = notify;
  action.sa_flags = SA_RESTART;
  sigemptyset(&action.sa_mask);
  return sigaction(signal, &action, NULL) == 0;
}

bool libo11y_signal_release(int signal) {
  struct sigaction now;
  return sigaction(signal, NULL, &now) == 0 && now.sa_handler == notify &&
         sigaction(signal, &before_catch[signal], NULL) == 0;
}
