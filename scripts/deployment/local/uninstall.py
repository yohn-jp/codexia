#!/usr/bin/env python3
"""Root entry of `sudo codexia-bootstrap uninstall`. Cloudflare resources are deleted by the unprivileged Bootstrap
(uninstall.mjs); only after it succeeds is the VM side removed here. Every run removes whatever is still present."""
import fcntl
import importlib.util
import os
from pathlib import Path
import pwd
import grp
import shutil
import signal
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("privilege_supervisor", HERE / "privilege-supervisor.py")
supervisor = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(supervisor)

# Written after the Cloudflare side is finished, removed last: a removal interrupted after the account is gone still knows it.
CLOUDFLARE_DONE = "var/lib/codexia-bootstrap/uninstall.cloudflare-done"
CONNECTOR = "codexia-cloudflared.service"
UNITS = (CONNECTOR, "codexia-api.socket", "codexia-api-gate.service")
PATHS = (
    "etc/systemd/system/codexia-cloudflared.service",
    "usr/local/lib/systemd/system/codexia-api.socket",
    "usr/local/lib/systemd/system/codexia-api-gate.service",
    "usr/local/sbin/codexia-api-gate",
    "etc/sudoers.d/codexia-api-gate",
    "etc/sudoers.d/codexia-bootstrap",
    "usr/bin/cloudflared",
    "etc/codexia",
    "opt/codexia",
    "home/codexia",
    "var/lib/codexia-bootstrap",
)


def find(query, key):
    try:
        return query(key)
    except KeyError:
        return None


def package_owned(path, run):
    return run(["/usr/bin/dpkg-query", "-S", str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
               check=False).returncode == 0


def remove_vm(root, run, lookup=pwd.getpwnam, group=grp.getgrnam):
    for unit in UNITS:
        # Absent units are the expected state of a rerun or of a partial installation.
        run(["/usr/bin/systemctl", "disable", "--now", unit], check=False, stderr=subprocess.DEVNULL)
        run(["/usr/bin/systemctl", "reset-failed", unit], check=False, stderr=subprocess.DEVNULL)
    account = find(lookup, "codexia")
    if account is not None:
        run(["/usr/bin/loginctl", "disable-linger", "codexia"], check=False)
        run(["/usr/bin/loginctl", "terminate-user", "codexia"], check=False, stderr=subprocess.DEVNULL)
        run(["/usr/bin/pkill", "-KILL", "-u", str(account.pw_uid)], check=False)
        # The home holds the rootless Podman volumes, secrets, images, Quadlets, State and local backups.
        run(["/usr/sbin/userdel", "--remove", "--force", "codexia"], check=True)
    if find(group, "codexia") is not None:
        run(["/usr/sbin/groupdel", "codexia"], check=True)
    for name in PATHS:
        path = root / name
        if not os.path.lexists(path) or (name == "usr/bin/cloudflared" and package_owned(path, run)):
            continue
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()
    run(["/usr/bin/systemctl", "daemon-reload"], check=True)


def remaining(root, run, lookup=pwd.getpwnam):
    return find(lookup, "codexia") is not None or any(
        os.path.lexists(root / name) and not (name == "usr/bin/cloudflared" and package_owned(root / name, run))
        for name in PATHS)


def delete_cloudflare(args, *, run=subprocess.run, launch=subprocess.Popen):
    """Run the unprivileged half. Its only privileged request is `S`: stop the connector before the Tunnel is deleted."""
    supervisor.ensure_linger(run=run)
    service = supervisor.service_identity()
    req_r, req_w = os.pipe()
    res_r, res_w = os.pipe()
    child = None

    def stop(_sig, _frame):
        if child is not None and child.poll() is None:
            child.send_signal(signal.SIGUSR2)

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    drop = ["/usr/bin/setpriv", f"--reuid={service['uid']}", f"--regid={service['gid']}", "--init-groups"]
    env = {**supervisor.service_environment(service),
           "CODEXIA_LEASE_REQUEST_FD": str(req_w), "CODEXIA_LEASE_RESPONSE_FD": str(res_r)}
    try:
        child = launch(drop + [f"{supervisor.PACKAGE}/node/bin/node",
                               f"{supervisor.PACKAGE}/scripts/deployment/local/bootstrap.mjs", "uninstall", *args],
                       cwd=service["home"], env=env, pass_fds=(req_w, res_r))
        os.close(req_w)
        os.close(res_r)
        req_w = res_r = None
        while os.read(req_r, 1) == b"S":
            stopped = run(["/usr/bin/systemctl", "stop", CONNECTOR], check=False).returncode
            # A unit that was never installed is already stopped.
            active = run(["/usr/bin/systemctl", "is-active", "--quiet", CONNECTOR], check=False).returncode == 0
            os.write(res_w, b"N" if active and stopped else b"Y")
        child.wait()
        return child.returncode if child.returncode >= 0 else 128 - child.returncode
    finally:
        for fd in (req_r, req_w, res_r, res_w):
            if fd is not None:
                os.close(fd)


def uninstall(args, *, root=Path("/"), run=subprocess.run, ask=supervisor.ask, lookup=pwd.getpwnam,
              cloudflare=delete_cloudflare):
    marker = root / CLOUDFLARE_DONE
    if not remaining(root, run, lookup):
        print("撤去するものはありません。", file=sys.stderr)
        return 0
    if not os.path.lexists(marker):
        account = find(lookup, "codexia")
        if account is not None and os.path.isdir(account.pw_dir):
            status = cloudflare(args)
            if status != 0:
                return status
        elif not ask("サービスアカウントがないため Cloudflare は確認しません（専用資源が残っている場合があります）。"
                     "VM に残る Codexia のファイルとアカウントを削除します。", "uninstall"):
            raise RuntimeError("承認されなかった。何も削除していない")
        marker.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        marker.touch(mode=0o600)
    remove_vm(root, run, lookup)
    print("撤去しました。パッケージは sudo apt purge codexia-bootstrap で削除できます。"
          "VM 外のバックアップ、age 鍵、OS の依存パッケージは残しています。", file=sys.stderr)
    return 0


def main():
    if os.getuid() != 0 or os.environ.get("SUDO_USER") in (None, "", "root", "codexia"):
        raise RuntimeError("独立した運用者から sudo で起動する")
    fd = os.open(supervisor.LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
            raise RuntimeError("sudo lease lock が不正")
        # The same lock as `run`: an installation and its removal never overlap.
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        checked = subprocess.run(["/bin/bash", f"{supervisor.PACKAGE}/scripts/deployment/package/package-integrity.sh"],
                                 check=False)
        if checked.returncode != 0:
            raise RuntimeError("codexia-bootstrap パッケージの整合性を確認できません。APT で再導入してください")
        return uninstall(sys.argv[1:])
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError) as error:
        print(f"uninstall: {error}", file=sys.stderr)
        sys.exit(3)
