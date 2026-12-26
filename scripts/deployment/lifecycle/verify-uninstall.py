#!/usr/bin/env python3
"""Root half of the uninstall acceptance on the disposable lifecycle host: verify-uninstall.py <uid> <gid> <fixture token>."""
import importlib.util
import os
from pathlib import Path
import pwd
import socket
import stat
import subprocess
import sys
from types import SimpleNamespace

_spec = importlib.util.spec_from_file_location("uninstall", Path(__file__).resolve().parents[1] / "local/uninstall.py")
uninstall = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(uninstall)

# This deletes a real installation. It runs only where the lifecycle fixture proved the host disposable; never `assert`,
# which `python -O` drops.
proof = Path("/run/codexia-lifecycle-disposable")
try:
    info = proof.lstat()
    proven = (stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600
              and len(sys.argv) == 4 and proof.read_text() == sys.argv[3]
              and not Path(uninstall.supervisor.PACKAGE).exists())
except OSError:
    proven = False
if not proven:
    sys.exit("verify-uninstall.py は使い捨ての lifecycle fixture 専用です。何も変更していません")
# The live kernel socket lookup must identify only the matching endpoint and connector PID.
# This uses an ordinary disposable loopback connection, not a Cloudflare resource or an SSH service.
for address, family in (("127.0.0.1", socket.AF_INET), ("::1", socket.AF_INET6)):
    with socket.create_server((address, 0), family=family) as listener:
        with socket.create_connection(listener.getsockname()[:2]) as client:
            with listener.accept()[0]:
                source, destination = client.getsockname(), client.getpeername()
                connection = f"{source[0]} {source[1]} {destination[0]} {destination[1]}"
                def observed_connector(argv, **kwargs):
                    if argv[0] == "/usr/bin/systemctl":
                        return SimpleNamespace(returncode=0, stdout=str(os.getpid()))
                    return subprocess.run(argv, **kwargs)
                def other_process(argv, **kwargs):
                    if argv[0] == "/usr/bin/systemctl":
                        return SimpleNamespace(returncode=0, stdout=str(os.getppid()))
                    return subprocess.run(argv, **kwargs)
                assert uninstall.cloudflare_ssh_peer(connection, run=observed_connector), "the live connector peer was not identified"
                assert not uninstall.cloudflare_ssh_peer(connection, run=other_process), "an unrelated local SSH peer was refused"
                assert not uninstall.cloudflare_ssh_peer(f"{source[0]} 1 {destination[0]} {destination[1]}", run=observed_connector)
print("uninstall connection ownership acceptance passed")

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
assert not Path("/var/lib/codexia-origin").exists(), "the removal left the origin socket directory"
assert other.read_text() == "keep"
other.unlink()
print("uninstall acceptance passed")
