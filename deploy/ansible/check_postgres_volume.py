#!/usr/bin/env python3
"""Read-only check for the repository's canonical PostgreSQL volume layout."""

import json
import os
import sys
from pathlib import Path


def inspect_volume(root: Path) -> dict[str, str]:
    try:
        if root.is_symlink() or not root.is_dir():
            return {"state": "mismatch", "reason": "invalid-volume-mountpoint"}

        major = "18"
        entries = {entry.name: entry for entry in os.scandir(root)}
        unexpected = set(entries) - {major, "lost+found"}
        if unexpected:
            return {"state": "mismatch", "reason": "unexpected-volume-layout"}

        major_entry = entries.get(major)
        if major_entry is None:
            return {"state": "empty"}
        if major_entry.is_symlink():
            return {"state": "mismatch", "reason": "symlinked-postgres-major-directory"}
        if not major_entry.is_dir(follow_symlinks=False):
            return {"state": "mismatch", "reason": "invalid-postgres-major-directory"}

        major_dir = root / major
        entries = {entry.name: entry for entry in os.scandir(major_dir)}
        if set(entries) - {"docker"}:
            return {"state": "mismatch", "reason": "unexpected-volume-layout"}
        pgdata_entry = entries.get("docker")
        if pgdata_entry is None:
            return {"state": "empty"}
        if pgdata_entry.is_symlink():
            return {"state": "mismatch", "reason": "symlinked-pgdata"}
        if not pgdata_entry.is_dir(follow_symlinks=False):
            return {"state": "mismatch", "reason": "invalid-pgdata"}

        pgdata = major_dir / "docker"
        children = list(os.scandir(pgdata))
        if not children:
            return {"state": "empty"}

        version_entry = next((entry for entry in children if entry.name == "PG_VERSION"), None)
        if version_entry is None or version_entry.is_symlink() or not version_entry.is_file(follow_symlinks=False):
            return {"state": "mismatch", "reason": "missing-pg-version"}

        version = (pgdata / "PG_VERSION").read_text(encoding="ascii").strip()
        if version != major:
            return {
                "state": "mismatch",
                "reason": "postgres-major-version",
                "version": version,
            }
        for directory in ("base", "global", "pg_wal"):
            entry = pgdata / directory
            if entry.is_symlink() or not entry.is_dir():
                return {"state": "mismatch", "reason": f"missing-core-directory-{directory}"}
        control = pgdata / "global" / "pg_control"
        if control.is_symlink() or not control.is_file():
            return {"state": "mismatch", "reason": "missing-pg-control"}
        return {"state": "ready", "version": version}
    except (OSError, UnicodeError):
        return {"state": "mismatch", "reason": "unreadable-volume"}


def main() -> int:
    if len(sys.argv) != 2:
        print(f"Usage: {Path(sys.argv[0]).name} VOLUME_MOUNTPOINT", file=sys.stderr)
        return 2
    print(json.dumps(inspect_volume(Path(sys.argv[1])), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
