#!/usr/bin/env python3
"""Open the existing deployment host.lock safely, then exec the source updater while retaining that lock fd."""
import fcntl
import ctypes
import os
from pathlib import Path
import pwd
import stat
import sys


def open_service_lock(path, uid, gid):
    """Create/open an owner-only lock without following symlinks; return the locked descriptor."""
    original_uid, original_gid = os.geteuid(), os.getegid()
    dropped = False
    try:
        if original_uid == 0:
            os.setegid(gid)
            os.seteuid(uid)
            dropped = True
        elif (original_uid, original_gid) != (uid, gid):
            raise RuntimeError("host lock はサービスアカウントからのみ開ける")
        parent = os.lstat(Path(path).parent)
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != uid or parent.st_gid != gid or stat.S_IMODE(parent.st_mode) != 0o700:
            raise RuntimeError("host lock directory の所有者・mode・種別が不正")
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_gid != gid or stat.S_IMODE(info.st_mode) != 0o600:
            os.close(fd)
            raise RuntimeError("host lock の所有者・mode・種別が不正")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    finally:
        if dropped:
            os.seteuid(0)
            os.setegid(original_gid)


def atomic_exchange(left, right):
    """Atomically exchange two same-filesystem paths; never emulate with two non-atomic renames."""
    for path in (left, right):
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode):
            raise RuntimeError("checkout swap target is not a normal directory")
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = libc.renameat2
    renameat2.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    renameat2.restype = ctypes.c_int
    if renameat2(-100, os.fsencode(left), -100, os.fsencode(right), 2) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), f"{left} <-> {right}")


def main():
    if len(sys.argv) == 6 and sys.argv[1] == "--exchange":
        left, right, uid_text, gid_text = sys.argv[2:]
        uid, gid = int(uid_text), int(gid_text)
        if os.geteuid() == 0:
            account = pwd.getpwnam("codexia")
            if uid <= 0 or (account.pw_uid, account.pw_gid) != (uid, gid):
                raise RuntimeError("checkout exchange のサービスアカウントが不正")
            os.initgroups(account.pw_name, gid)
            os.setgid(gid)
            os.setuid(uid)
        elif (os.geteuid(), os.getegid()) != (uid, gid):
            raise RuntimeError("checkout exchange の実行主体が不正")
        atomic_exchange(left, right)
        return
    if os.geteuid() != 0 or len(sys.argv) != 5:
        raise RuntimeError("checkout lock launcher は root prepare-host からのみ起動する")
    lock_path, uid_text, gid_text, entry = sys.argv[1:]
    uid, gid = int(uid_text), int(gid_text)
    account = pwd.getpwnam("codexia")
    if (account.pw_uid, account.pw_gid) != (uid, gid):
        raise RuntimeError("service account が product contract と一致しない")
    fd = open_service_lock(lock_path, uid, gid)
    os.set_inheritable(fd, True)
    env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "CODEXIA_HOST_LOCK_HELD": "true"}
    for key in ("TERM", "COLORTERM"):
        value = os.environ.get(key, "")
        if value and len(value) <= 64 and all(c.isalnum() or c in "._+-" for c in value):
            env[key] = value
    if os.environ.get("NO_COLOR") is not None:
        env["NO_COLOR"] = "1"
    os.execve("/usr/bin/bash", ["bash", entry, "--internal-install-checkout"], env)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as error:
        print(f"停止: {error}", file=sys.stderr)
        raise SystemExit(2)
