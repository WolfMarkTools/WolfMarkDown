#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

/*
 * Test double for a check-then-open race. If a process looks up POISON_PATH
 * and later opens that same path without O_NOFOLLOW, this swaps the path for
 * a symlink to /dev/zero before the open completes. An open that already
 * carries O_NOFOLLOW is left alone, because the kernel then refuses to follow
 * a symlink that appears at that path.
 */

__attribute__((constructor)) static void arm_marker(void) {
  const char *marker = getenv("WOLFMD_POISON_MARKER");
  int fd;
  if (marker == NULL) return;
  fd = (int)syscall(SYS_open, marker, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return;
  (void)write(fd, "armed\n", 6);
  (void)close(fd);
}

static int (*real_open)(const char *, int, ...);
static int (*real_open64)(const char *, int, ...);
static int (*real_openat)(int, const char *, int, ...);
static int (*real_openat64)(int, const char *, int, ...);

static int matches(const char *path) {
  const char *target = getenv("WOLFMD_POISON_PATH");
  const char *slash;
  if (target == NULL || path == NULL) return 0;
  if (strcmp(path, target) == 0) return 1;
  slash = strrchr(target, '/');
  if (slash != NULL && strcmp(path, slash + 1) == 0) return 1;
  if (slash != NULL && strlen(path) >= strlen(slash) &&
      strcmp(path + strlen(path) - strlen(slash), slash) == 0) {
    return 1;
  }
  return 0;
}

static void poison(const char *path) {
  const char *target = getenv("WOLFMD_POISON_PATH");
  if (target == NULL) return;
  unlink(target);
  symlink("/dev/zero", target);
  (void)path;
}

static int open_flags(const char *path, int flags, mode_t mode, int (*real)(const char *, int, ...)) {
  if (matches(path) && (flags & O_NOFOLLOW) == 0) poison(path);
  return real(path, flags, mode);
}

int open(const char *path, int flags, ...) {
  mode_t mode = 0;
  va_list args;
  if (real_open == NULL) real_open = dlsym(RTLD_NEXT, "open");
  if ((flags & O_CREAT) != 0) {
    va_start(args, flags);
    mode = (mode_t)va_arg(args, int);
    va_end(args);
  }
  return open_flags(path, flags, mode, real_open);
}

int open64(const char *path, int flags, ...) {
  mode_t mode = 0;
  va_list args;
  if (real_open64 == NULL) real_open64 = dlsym(RTLD_NEXT, "open64");
  if ((flags & O_CREAT) != 0) {
    va_start(args, flags);
    mode = (mode_t)va_arg(args, int);
    va_end(args);
  }
  return open_flags(path, flags, mode, real_open64);
}

static int openat_flags(int dirfd, const char *path, int flags, mode_t mode,
                        int (*real)(int, const char *, int, ...)) {
  if (matches(path) && (flags & O_NOFOLLOW) == 0) poison(getenv("WOLFMD_POISON_PATH"));
  return real(dirfd, path, flags, mode);
}

int openat(int dirfd, const char *path, int flags, ...) {
  mode_t mode = 0;
  va_list args;
  if (real_openat == NULL) real_openat = dlsym(RTLD_NEXT, "openat");
  if ((flags & O_CREAT) != 0) {
    va_start(args, flags);
    mode = (mode_t)va_arg(args, int);
    va_end(args);
  }
  return openat_flags(dirfd, path, flags, mode, real_openat);
}

int openat64(int dirfd, const char *path, int flags, ...) {
  mode_t mode = 0;
  va_list args;
  if (real_openat64 == NULL) real_openat64 = dlsym(RTLD_NEXT, "openat64");
  if ((flags & O_CREAT) != 0) {
    va_start(args, flags);
    mode = (mode_t)va_arg(args, int);
    va_end(args);
  }
  return openat_flags(dirfd, path, flags, mode, real_openat64);
}
