#define _GNU_SOURCE

#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/*
 * Swaps the lock directory for a different directory the moment a lock
 * path underneath it is created by name. A mkdir of /proc/self/fd/<n>/...
 * is left alone so a lock created on a directory file descriptor still
 * lands in the directory that was opened.
 */

static int (*real_mkdir)(const char *, mode_t);
static int (*real_stat)(const char *, struct stat *);
static int (*real_rename)(const char *, const char *);

static void init_syms(void) {
  if (!real_mkdir) real_mkdir = dlsym(RTLD_NEXT, "mkdir");
  if (!real_stat) real_stat = dlsym(RTLD_NEXT, "stat");
  if (!real_rename) real_rename = dlsym(RTLD_NEXT, "rename");
}

static int ends_with_lock(const char *path) {
  size_t length = strlen(path);
  return length >= 5 && strcmp(path + length - 5, ".lock") == 0;
}

static void log_parent(const char *path) {
  const char *log_path = getenv("WOLF_LOCK_LOG");
  if (!log_path) return;
  char parent[4096];
  if (strlen(path) >= sizeof parent) return;
  memcpy(parent, path, strlen(path) + 1);
  char *slash = strrchr(parent, '/');
  if (!slash || slash == parent) return;
  *slash = '\0';
  struct stat info;
  if (real_stat(parent, &info) != 0) return;
  FILE *log = fopen(log_path, "a");
  if (!log) return;
  fprintf(log, "%llu:%llu\n", (unsigned long long)info.st_dev, (unsigned long long)info.st_ino);
  fclose(log);
}

static void swap_scope(void) {
  static int swapped = 0;
  if (swapped) return;
  const char *scope = getenv("WOLF_LOCK_SCOPE");
  const char *bad = getenv("WOLF_LOCK_BAD");
  const char *hold = getenv("WOLF_LOCK_HOLD");
  if (!scope || !bad || !hold) return;
  swapped = 1;
  if (real_rename(scope, hold) != 0) return;
  if (real_rename(bad, scope) != 0) {
    real_rename(hold, scope);
  }
}

int mkdir(const char *path, mode_t mode) {
  init_syms();
  const char *scope = getenv("WOLF_LOCK_SCOPE");
  if (path && scope && strncmp(path, scope, strlen(scope)) == 0 && path[strlen(scope)] == '/') {
    swap_scope();
  }
  int result = real_mkdir(path, mode);
  if (result == 0 && path && ends_with_lock(path)) log_parent(path);
  return result;
}
