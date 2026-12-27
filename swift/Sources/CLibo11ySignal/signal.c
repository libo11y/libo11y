#include "CLibo11ySignal.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <string.h>
#include <unistd.h>

static pthread_once_t once = PTHREAD_ONCE_INIT;
static int ends[2] = {-1, -1};
static pid_t owner;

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
  // A forked child has the same pipe, and its signals are not the parent's.
  if (getpid() == owner) {
    unsigned char number = (unsigned char)signal;
    ssize_t written = write(ends[1], &number, 1);
    (void)written;
  }
  errno = saved;
}

bool libo11y_signal_catch(int signal, struct sigaction *before) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  // Unlike an ignored signal, a program that this one starts does not inherit it.
  action.sa_handler = notify;
  action.sa_flags = SA_RESTART;
  sigemptyset(&action.sa_mask);
  return sigaction(signal, &action, before) == 0;
}

void libo11y_signal_release(int signal, const struct sigaction *before) {
  struct sigaction now;
  if (sigaction(signal, NULL, &now) == 0 && now.sa_handler == notify) {
    sigaction(signal, before, NULL);
  }
}
