#!/usr/bin/env python3
"""Own the OpenTofu State credential files on the rootless service account.

`ensure` creates the State encryption passphrase and the PGPASSFILE only when absent (never rotates),
`verify` checks owner, mode, type and format without printing contents, and `password` writes the
State role password to stdout for the PostgreSQL base operation State SQL step. Secret values are not passed in argv or the helper environment.
"""
import base64
import os
from pathlib import Path
import re
import secrets
import stat
import sys

DATABASE = "tofu_state"
ROLE = "codexia_state"
PASSPHRASE_FILE = "state.passphrase"
PGPASS_FILE = "state.pgpass"
PASSPHRASE_PATTERN = re.compile(r"[A-Za-z0-9_-]{48,}")
PGPASS_PATTERN = re.compile(rf"\*:\*:{DATABASE}:{ROLE}:([0-9a-f]{{64}})")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def checked_directory(directory):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(directory, flags)
    info = os.fstat(fd)
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
            "State credential directory must be owner-only (0700)")
    return fd


def read_file(dir_fd, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                and stat.S_IMODE(info.st_mode) == 0o600, f"{name} must be one owner-only regular file (0600)")
        with os.fdopen(fd, "r", encoding="ascii", closefd=False) as handle:
            return handle.read()
    finally:
        os.close(fd)


def exists(dir_fd, name):
    try:
        os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return True


def create_file(dir_fd, name, content):
    """Publish complete contents only, so an interruption never leaves a partial credential under its final name."""
    if exists(dir_fd, name):
        return False
    staged = f".{name}.new"
    if exists(dir_fd, staged):
        os.unlink(staged, dir_fd=dir_fd)
    fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dir_fd)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, content.encode("ascii"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.rename(staged, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    os.fsync(dir_fd)
    return True


def verified(dir_fd):
    passphrase = read_file(dir_fd, PASSPHRASE_FILE)
    require(PASSPHRASE_PATTERN.fullmatch(passphrase.strip()) and passphrase.strip() == passphrase.rstrip("\n"),
            "State passphrase is malformed")
    pgpass = PGPASS_PATTERN.fullmatch(read_file(dir_fd, PGPASS_FILE).rstrip("\n"))
    require(pgpass, "State PGPASSFILE is malformed")
    return pgpass.group(1)


def ensure(directory):
    path = Path(directory)
    require(path.is_absolute() and ".." not in path.parts, "State credential directory must be absolute")
    os.makedirs(path, mode=0o700, exist_ok=True)
    dir_fd = checked_directory(path)
    try:
        # The passphrase is written first: without it, an existing PGPASSFILE means the State key was lost, not an unfinished run.
        require(exists(dir_fd, PASSPHRASE_FILE) or not exists(dir_fd, PGPASS_FILE), "State passphrase is lost")
        created = []
        if create_file(dir_fd, PASSPHRASE_FILE, base64.urlsafe_b64encode(secrets.token_bytes(48)).decode().rstrip("=")):
            created.append(PASSPHRASE_FILE)
        if create_file(dir_fd, PGPASS_FILE, f"*:*:{DATABASE}:{ROLE}:{secrets.token_hex(32)}\n"):
            created.append(PGPASS_FILE)
        verified(dir_fd)
        return created
    finally:
        os.close(dir_fd)


def main(argv):
    try:
        require(len(argv) == 3 and argv[1] in ("ensure", "verify", "password"), "usage: ensure|verify|password DIRECTORY")
        if argv[1] == "ensure":
            created = ensure(argv[2])
            print("CREATED " + " ".join(created) if created else "UNCHANGED")
        else:
            dir_fd = checked_directory(argv[2])
            try:
                password = verified(dir_fd)
            finally:
                os.close(dir_fd)
            if argv[1] == "password":
                sys.stdout.write(password)
    except (OSError, ValueError) as error:
        print(f"State credential files are unsafe: {type(error).__name__}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
