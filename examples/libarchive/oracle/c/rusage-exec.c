#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

static uint64_t rusage_max_rss_bytes(const struct rusage *ru) {
#if defined(__APPLE__)
  return (uint64_t)ru->ru_maxrss;
#else
  return (uint64_t)ru->ru_maxrss * 1024ull;
#endif
}

int main(int argc, char **argv) {
  const char *rusage_out = NULL;
  int cmd_index = -1;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--rusage-out") == 0 && i + 1 < argc) {
      rusage_out = argv[++i];
    } else if (strcmp(argv[i], "--") == 0) {
      cmd_index = i + 1;
      break;
    } else {
      cmd_index = i;
      break;
    }
  }
  if (!rusage_out || cmd_index < 0 || cmd_index >= argc) {
    fprintf(stderr, "usage: rusage-exec --rusage-out <file> -- <command> [args...]\n");
    return 2;
  }

  pid_t pid = fork();
  if (pid < 0) {
    perror("fork");
    return 2;
  }
  if (pid == 0) {
    execvp(argv[cmd_index], argv + cmd_index);
    perror("execvp");
    _exit(127);
  }

  int status = 0;
  struct rusage ru;
  memset(&ru, 0, sizeof(ru));
  while (wait4(pid, &status, 0, &ru) < 0) {
    if (errno == EINTR) continue;
    perror("wait4");
    return 2;
  }

  FILE *fp = fopen(rusage_out, "wb");
  if (!fp) {
    perror("fopen");
    return 2;
  }
  uint64_t max_rss = rusage_max_rss_bytes(&ru);
  int exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  int term_sig = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
  fprintf(fp, "{\"max_rss_bytes\":%llu,\"exit_code\":%d,\"signal\":%d}\n",
    (unsigned long long)max_rss, exit_code, term_sig);
  fclose(fp);

  if (WIFSIGNALED(status)) {
    raise(WTERMSIG(status));
    return 128 + WTERMSIG(status);
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
