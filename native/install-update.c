// Child of the GUI. No privilege elevation and no shell commands. Both app
// bundles were verified by the GUI and must still be the same directories.
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int same_bundle(const char *path, const char *identity) {
    struct stat s;
    char actual[80];
    if (lstat(path, &s) || !S_ISDIR(s.st_mode)) return 0;
    snprintf(actual, sizeof(actual), "%llu:%llu",
             (unsigned long long)s.st_dev, (unsigned long long)s.st_ino);
    return !strcmp(identity, actual);
}

static int launch(const char *bundle) {
    char executable[PATH_MAX];
    if (snprintf(executable, sizeof(executable), "%s/Contents/MacOS/Eltex Developer Studio", bundle)
        >= (int)sizeof(executable)) return 0;
    char *args[] = { executable, NULL };
    pid_t pid;
    if (posix_spawn(&pid, executable, NULL, NULL, args, environ)) return 0;
    // Catch dyld/initialization failures. A normal user quit isn't a failed launch.
    for (unsigned i = 0; i < 50; i++) {
        int status;
        pid_t result = waitpid(pid, &status, WNOHANG);
        if (result == pid) return WIFEXITED(status) && WEXITSTATUS(status) == 0;
        if (result < 0 && errno != EINTR) return 1;
        usleep(100000);
    }
    return 1;
}

int main(int argc, char **argv) {
    if (argc != 6) return 64;
    const char *app = argv[1], *candidate = argv[2];
    const char *old_id = argv[3], *new_id = argv[4];
    char *end;
    long parent = strtol(argv[5], &end, 10);
    if (*end || parent <= 1 || parent > INT_MAX || !strcmp(old_id, new_id)) return 64;
    // Never start a second GUI while the old one still owns the profile.
    for (unsigned i = 0; i < 600; i++) {
        if (kill((pid_t)parent, 0) < 0 && errno == ESRCH) break;
        if (i == 599) return 75;
        usleep(100000);
    }
    if (!same_bundle(app, old_id) || !same_bundle(candidate, new_id)) return 74;
    // On unsupported volumes keep the original app. No delete+rename gap.
    if (renamex_np(app, candidate, RENAME_SWAP)) {
        launch(app);
        return 74;
    }
    // Leave the previous bundle in private staging. Long-lived --mcp peers
    // may still have the old binaries mapped when the GUI restarts.
    if (launch(app)) return 0;
    if (same_bundle(app, new_id) && same_bundle(candidate, old_id) &&
        renamex_np(app, candidate, RENAME_SWAP) == 0) launch(app);
    return 70;
}
