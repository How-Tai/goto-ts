#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <errno.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

// Unprivileged helper: Linux has no Node fs API for RENAME_EXCHANGE.
int main(int argc, char **argv) {
    struct stat a, b;
    if (argc != 3) return 2;
    if (lstat(argv[1], &a) || lstat(argv[2], &b) || !S_ISDIR(a.st_mode) || !S_ISDIR(b.st_mode)) {
        fputs("Both exchange paths must be real directories.\n", stderr);
        return 2;
    }
    if (syscall(SYS_renameat2, AT_FDCWD, argv[1], AT_FDCWD, argv[2], 2 /* RENAME_EXCHANGE */)) {
        fprintf(stderr, "Atomic testcase exchange failed: %s\n", strerror(errno));
        return 1;
    }
    return 0;
}
