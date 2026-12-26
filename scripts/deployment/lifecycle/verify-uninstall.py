#!/usr/bin/env python3
"""Root half of the uninstall acceptance on the disposable lifecycle host: verify-uninstall.py <uid> <gid>."""
import importlib.util
import os
from pathlib import Path
import pwd
import subprocess
import sys

_spec = importlib.util.spec_from_file_location("uninstall", Path(__file__).resolve().parents[1] / "local/uninstall.py")
uninstall = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(uninstall)

assert os.environ.get("SUDO_USER") and Path("/home/codexia").is_dir(), "disposable lifecycle host only"
identity = (int(sys.argv[1]), int(sys.argv[2]))
home = Path("/home/codexia")
external = home / "codexia-external-backup"
# Data the removal does not own: it must survive untouched.
other = Path("/var/tmp/codexia-uninstall-unrelated")
other.write_text("keep")

external.mkdir()
subprocess.run(["/usr/bin/mount", "-t", "tmpfs", "tmpfs", str(external)], check=True)
try:
    (external / "backup.age").write_text("external")
    try:
        uninstall.remove_vm(Path("/"), subprocess.run, identity=identity)
    except RuntimeError as error:
        print(f"refused: {error}")
    else:
        raise AssertionError("a mount inside the home was not refused")
    assert (external / "backup.age").read_text() == "external" and pwd.getpwnam("codexia").pw_uid == identity[0]
    assert (home / ".config").is_dir() and Path("/etc/codexia").is_dir(), "a refused removal deleted something"
finally:
    subprocess.run(["/usr/bin/umount", str(external)], check=True)

uninstall.remove_vm(Path("/"), subprocess.run, identity=identity)
# A rerun after the account is gone finds nothing to delete and succeeds.
uninstall.remove_vm(Path("/"), subprocess.run, identity=identity)
assert not uninstall.remaining(Path("/")), "the removal left product files or the account"
assert other.read_text() == "keep"
other.unlink()
print("uninstall acceptance passed")
