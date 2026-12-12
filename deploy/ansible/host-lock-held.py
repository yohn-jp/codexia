#!/usr/bin/env python3
"""Verify that the deployment host lock is already held by the calling common engine (no second lock is taken).

Usage: host-lock-held.py <host.lock> <engine-pid>

The common engine takes `host.lock` with flock(2) on an open file description it keeps (descriptor 9) while it runs
Ansible. A nested `flock --nonblock` on the same file opens a different description and can never succeed, so nested
tasks verify the declared holder instead of acquiring again. Exit 0 only when ALL of these hold:
  - the lock is an owner-only regular file (not a symlink) owned by the caller (or the caller is root, as the package guard is);
  - the engine process is an ancestor of this process (it really is the caller);
  - the engine holds a descriptor on exactly this file;
  - the kernel reports an exclusive FLOCK on this inode.
Anything else exits 1; this never relaxes the lock, it only refuses to deadlock against its own caller.
"""
import os
import stat
import sys


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def parent(pid):
    with open(f"/proc/{pid}/stat", "rb") as handle:
        return int(handle.read().rsplit(b")", 1)[1].split()[1])


def main(argv):
    if len(argv) != 3 or not argv[2].isdigit():
        fail("usage: host-lock-held.py <host.lock> <engine-pid>")
    lock, holder = argv[1], int(argv[2])
    try:
        info = os.lstat(lock)
    except OSError:
        fail("The host lock is missing")
    if not stat.S_ISREG(info.st_mode) or os.getuid() not in (0, info.st_uid) or stat.S_IMODE(info.st_mode) != 0o600:
        fail("The host lock is not an owner-only regular file")
    pid, ancestor = os.getpid(), False
    for _ in range(64):
        try:
            pid = parent(pid)
        except (OSError, ValueError, IndexError):
            break
        if pid == holder:
            ancestor = True
            break
        if pid <= 1:
            break
    if not ancestor:
        fail("The declared lock holder is not an ancestor of this process")
    # The engine keeps the lock's open file description under an arbitrary number (children receive it as 9).
    found = False
    held_via_fdinfo = False
    needle = f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}:{info.st_ino}"
    try:
        for name in os.listdir(f"/proc/{holder}/fd"):
            try:
                held = os.stat(f"/proc/{holder}/fd/{name}")
            except OSError:
                continue
            if (held.st_dev, held.st_ino) != (info.st_dev, info.st_ino):
                continue
            found = True
            # /proc/locks can be namespace-filtered. fdinfo describes the exact open
            # file description retained by this verified ancestor, not a global guess.
            try:
                with open(f"/proc/{holder}/fdinfo/{name}", encoding="utf-8") as fdinfo:
                    if any(line.startswith("lock:") and "FLOCK" in line and "WRITE" in line and needle in line
                           for line in fdinfo):
                        held_via_fdinfo = True
            except OSError:
                pass
    except OSError:
        fail("The declared lock holder cannot be inspected")
    if not found:
        fail("The declared holder does not hold the host lock descriptor")
    with open("/proc/locks", encoding="utf-8") as locks:
        visible_in_proc_locks = any("FLOCK" in line and "WRITE" in line and needle in line for line in locks)
    if not (held_via_fdinfo or visible_in_proc_locks):
        fail("The host lock is not held")
    print("host lock held by the common engine")


if __name__ == "__main__":
    main(sys.argv)
