#!/usr/bin/env python3
"""R4-only privilege lease. The non-root Bootstrap owns all deployment decisions."""
import datetime
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import select
import signal
import stat
import subprocess
import sys
import tempfile
import time

PACKAGE = "/usr/lib/codexia-bootstrap"
TTL_SECONDS = 600
POLICY = Path("/etc/sudoers.d/codexia-bootstrap")
LOCK = "/run/codexia-bootstrap-sudo.lock"
STAGES = {b"B": "bootstrap", b"C": "connector"}
RULE = "codexia ALL=(root) NOTAFTER={} NOPASSWD: ALL\n"
STAMP = "%Y%m%d%H%M%SZ"


def service_identity(contract_file=None, *, lookup=pwd.getpwnam):
    contract_path = Path(contract_file) if contract_file else Path(__file__).resolve().parents[3] / "deploy/product-contract.json"
    contract = json.loads(contract_path.read_text())
    account = lookup("codexia")
    uid, gid = contract.get("serviceUid"), contract.get("serviceGid")
    if not isinstance(uid, int) or not isinstance(gid, int) or (account.pw_uid, account.pw_gid) != (uid, gid):
        raise RuntimeError("サービスアカウントのuid/gidがproduct-contract.jsonと一致しない")
    if not account.pw_dir.startswith("/"):
        raise RuntimeError("サービスアカウントのホームを特定できない")
    return {"username": account.pw_name, "uid": uid, "gid": gid, "home": account.pw_dir}


def service_environment(service):
    uid, home, username = service["uid"], service["home"], service["username"]
    env = {"PATH": "/usr/lib/codexia-bootstrap/bin:/usr/local/bin:/usr/bin:/bin", "HOME": home, "USER": username, "LOGNAME": username,
           "LANG": "C.UTF-8", "XDG_RUNTIME_DIR": f"/run/user/{uid}",
           "DBUS_SESSION_BUS_ADDRESS": f"unix:path=/run/user/{uid}/bus"}
    for key in ("TERM", "COLORTERM"):
        value = os.environ.get(key, "")
        if value and len(value) <= 64 and all(c.isalnum() or c in "._+-" for c in value):
            env[key] = value
    if os.environ.get("NO_COLOR") is not None:
        env["NO_COLOR"] = "1"
    return env


def probe():
    service = service_identity()
    drop = ["/usr/bin/setpriv", f"--reuid={service['uid']}", f"--regid={service['gid']}", "--init-groups"]
    env = service_environment(service)
    # Verify policy parsing separately from an authorization denial.
    subprocess.run(["/usr/sbin/visudo", "-c", "-q"], check=True, timeout=15)
    listing = subprocess.run(["/usr/bin/sudo", "-n", "-l", "-U", service["username"], "-u", "root", "--", "/usr/bin/true"],
                             env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15, check=False)
    result = subprocess.run(drop + ["/usr/bin/sudo", "-n", "-k", "-u", "root", "--", "/usr/bin/true"],
                            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15, check=False)
    if result.returncode not in (0, 1) or listing.returncode != result.returncode:
        raise RuntimeError("sudo の検証結果が不明")
    return result.returncode == 0


def require_timed_sudoers(run=subprocess.run):
    """The lease expires through sudoers `NOTAFTER`, which sudo-rs (Ubuntu 26.04 default) rejects as unsupported."""
    banner = run(["/usr/bin/sudo", "--version"], capture_output=True, text=True, timeout=15, check=True).stdout
    if "sudo-rs" in banner.lower():
        raise RuntimeError("既定の sudo が sudo-rs で、期限付き sudoers (NOTAFTER) を扱えない。"
                           "導入入口の承認（--switch-sudo-ws）で sudo.ws に切り替えてから再実行する。何も付与していない")


def validate(path):
    subprocess.run(["/usr/sbin/visudo", "-cf", str(path)], check=True, stdout=subprocess.DEVNULL)


class Lease:
    def __init__(self, policy=POLICY, *, clock=time.time, monotonic=time.monotonic, check=probe,
                 verify=validate, owner=0):
        self.policy, self.clock, self.monotonic = policy, clock, monotonic
        self.check, self.verify, self.owner = check, verify, owner
        self.identity = None
        self.deadline = None
        self.expires = None

    def _identity(self):
        info = self.policy.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != self.owner or stat.S_IMODE(info.st_mode) != 0o440:
            raise RuntimeError("未知の sudoers ファイル。変更しない")
        return info.st_dev, info.st_ino

    def _absent(self):
        if self.check():
            raise RuntimeError("包括 sudo 権限が残存。独立確認が必要")

    def prepare(self):
        # The supervisor lock excludes other supervisors. Never remove unknown or still-active policy.
        try:
            self._identity()
        except FileNotFoundError:
            self._absent()
            return
        match = re.fullmatch(re.escape(RULE).replace(r"\{\}", r"([0-9]{14}Z)"), self.policy.read_text())
        if not match:
            raise RuntimeError("未知の sudoers 設定。変更しない")
        expires = datetime.datetime.strptime(match[1], STAMP).replace(tzinfo=datetime.timezone.utc).timestamp()
        if expires > self.clock():
            raise RuntimeError("有効な一時 sudoers が残存。変更しない")
        self.policy.unlink()
        self._absent()

    def acquire(self):
        if self.identity is not None:
            raise RuntimeError("一時 sudo の重複付与は禁止")
        self._absent()
        expires = datetime.datetime.fromtimestamp(self.clock() + TTL_SECONDS, datetime.timezone.utc).strftime(STAMP)
        self.expires = datetime.datetime.strptime(expires, STAMP).replace(tzinfo=datetime.timezone.utc).timestamp()
        self.deadline = self.monotonic() + TTL_SECONDS
        fd, name = tempfile.mkstemp(prefix=".codexia-bootstrap-", dir=self.policy.parent)
        try:
            with os.fdopen(fd, "w") as stream:
                stream.write(RULE.format(expires))
                stream.flush()
                os.fchmod(stream.fileno(), 0o440)
                os.fsync(stream.fileno())
                info = os.fstat(stream.fileno())
                if info.st_uid != self.owner:
                    raise RuntimeError("sudoers の所有者が不正")
                identity = (info.st_dev, info.st_ino)
            self.verify(name)
            # Publish only a validated regular file, without overwriting any existing rule.
            os.link(name, self.policy)
            self.identity = identity
            if self._identity() != self.identity or not self.check():
                raise RuntimeError("一時 sudo の付与を検証できない")
        finally:
            os.unlink(name)

    def expired(self):
        return self.monotonic() >= self.deadline or self.clock() >= self.expires

    def release(self):
        if self.identity is None:
            raise RuntimeError("未付与の sudo lease")
        within = not self.expired()
        if self._identity() != self.identity:
            raise RuntimeError("sudoers の identity が変化。無断撤去しない")
        self.policy.unlink()
        self.identity = None
        self._absent()
        return within


def approve(stage, child, stopping):
    # The child is blocked waiting for the response; only the already authenticated operator can approve.
    print(f"\n{stage}: root への包括 sudo を最大10分間許可する場合は {stage} と入力: ", end="", file=sys.stderr, flush=True)
    with open("/dev/tty", "rb", buffering=0) as tty:
        while child.poll() is None and not stopping():
            if select.select([tty], [], [], 0.25)[0]:
                return os.read(tty.fileno(), 128).strip() == stage.encode() and not stopping()
    return False


def supervise(args, lease, *, service, launch=subprocess.Popen, confirm=approve):
    req_r, req_w = os.pipe()
    res_r, res_w = os.pipe()
    child = None
    stopped = False
    status = 3
    drop = ["/usr/bin/setpriv", f"--reuid={service['uid']}", f"--regid={service['gid']}", "--init-groups"]
    env = service_environment(service)

    def stop(sig, _frame):
        nonlocal stopped
        stopped = True
        # The original signal may also reach the child via sudo / the terminal process group.
        # Forward only the internal, idempotent graceful-stop signal. Re-sending SIGINT/TERM/HUP
        # would count as a second interruption in the canonical Node lifecycle and force cleanup
        # while an Ansible transaction still owns the host lock.
        if child is not None and child.poll() is None:
            child.send_signal(signal.SIGUSR2)

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    try:
        child = launch(
            drop + [f"{PACKAGE}/node/bin/node", f"{PACKAGE}/scripts/deployment/local/bootstrap.mjs", "run", *args],
            cwd=service["home"], env={**env, "CODEXIA_LEASE_REQUEST_FD": str(req_w), "CODEXIA_LEASE_RESPONSE_FD": str(res_r)},
            pass_fds=(req_w, res_r))
        os.close(req_w)
        req_w = None
        os.close(res_r)
        res_r = None
        used = set()
        timed_out = False
        denied = False

        def respond(value):
            # A child that exits after receiving the graceful-stop signal may close the response
            # pipe before the parent can return its refusal. That is not a lease cleanup failure.
            try:
                os.write(res_w, value)
            except BrokenPipeError:
                if value != b"N" or child.poll() is None:
                    raise

        while child.poll() is None:
            if lease.identity is not None and lease.expired():
                lease.release()
                timed_out = True
                print("sudo lease: 期限超過・撤去確認済み（後続処理禁止）", file=sys.stderr, flush=True)
            if not select.select([req_r], [], [], 0.25)[0]:
                continue
            request = os.read(req_r, 1)
            if not request:
                # A clean child closes its pipe just before waitpid observes exit.
                child.wait(timeout=2)
                break
            if request in STAGES and request not in used and lease.identity is None and not stopped and not timed_out:
                used.add(request)
                if confirm(STAGES[request], child, lambda: stopped) and child.poll() is None and not stopped:
                    lease.acquire()
                    print(f"sudo lease: {STAGES[request]} 有効期限 {datetime.datetime.fromtimestamp(lease.expires, datetime.timezone.utc).isoformat()}", file=sys.stderr, flush=True)
                    respond(b"Y")
                else:
                    denied = True
                    respond(b"N")
            elif request == b"R" and timed_out:
                denied = True
                respond(b"N")
            elif request == b"R" and lease.identity is not None:
                elapsed = TTL_SECONDS - (lease.deadline - lease.monotonic())
                within = lease.release()
                print(f"sudo lease: 撤去確認済み（{elapsed:.1f}秒、期限内={within}）", file=sys.stderr, flush=True)
                timed_out = not within
                if not within:
                    denied = True
                respond(b"Y" if within else b"N")
            else:
                raise RuntimeError("不正な sudo lease 要求")
        if child.poll() is None:
            # Unexpected channel loss: stop new operations and let the existing host lock protect any ongoing operation.
            child.send_signal(signal.SIGTERM)
            raise RuntimeError("sudo lease 経路が切断")
        status = child.returncode if child.returncode >= 0 else 128 - child.returncode
        if status == 0 and (timed_out or denied or lease.identity is not None):
            print("sudo lease: 完了未確認", file=sys.stderr)
            status = 3
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"sudo lease: UNKNOWN — {error}", file=sys.stderr)
        if child is not None and child.poll() is None:
            child.send_signal(signal.SIGTERM)
    finally:
        try:
            if lease.identity is not None:
                lease.release()
            lease._absent()
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            print(f"sudo lease 後始末: UNKNOWN — {error}", file=sys.stderr)
            status = 3
        for fd in (req_r, req_w, res_r, res_w):
            if fd is not None:
                os.close(fd)
    return status


def main():
    if os.getuid() != 0 or os.environ.get("SUDO_USER") in (None, "", "root", "codexia"):
        raise RuntimeError("独立した運用者から sudo で起動する")
    service = service_identity()
    fd = os.open(LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
            raise RuntimeError("sudo lease lock が不正")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lease = Lease()
        lease.prepare()  # reclaiming a verified expired fragment never needs NOTAFTER support, so it precedes the grant check
        require_timed_sudoers()
        return supervise(sys.argv[1:], lease, service=service)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError) as error:
        print(f"sudo lease: UNKNOWN — {error}", file=sys.stderr)
        sys.exit(3)
