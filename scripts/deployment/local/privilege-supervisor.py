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
import shutil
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
ACCOUNT_INTENT = Path("/var/lib/codexia-bootstrap/service-account.pending")
SERVICE_HOME = "/home/codexia"
# Exists only while an approved removal (uninstall.py) is deleting the VM side.
UNINSTALL_MARKER = "var/lib/codexia-bootstrap/uninstall.started"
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
                           "sudo.ws への切替が必要。何も付与していない")


def validate(path):
    subprocess.run(["/usr/sbin/visudo", "-cf", str(path)], check=True, stdout=subprocess.DEVNULL)


def ask(prompt, answer):
    """The operator approves by typing `answer` on the terminal. One line is read byte by byte, so no later input is consumed."""
    print(f"\n{prompt}\n承認する場合は {answer} と入力: ", end="", file=sys.stderr, flush=True)
    with open("/dev/tty", "rb", buffering=0) as tty:
        line = b""
        while not line.endswith(b"\n") and len(line) < 128:
            byte = os.read(tty.fileno(), 1)
            if not byte:
                break
            line += byte
    return line.strip() == answer.encode()


def sudo_is_rs():
    banner = subprocess.run(["/usr/bin/sudo", "--version"], capture_output=True, text=True, timeout=15, check=False).stdout
    return banner.lower().startswith("sudo-rs")


def ensure_original_sudo(*, ask=ask, run=subprocess.run, is_rs=sudo_is_rs):
    """R4's temporary lease uses sudoers `NOTAFTER`, which sudo-rs (the Ubuntu 26.04 default) rejects. Switching is host
    configuration, so it needs the operator's explicit approval; sudo-rs is never removed."""
    if not is_rs():
        return
    if not ask("既定の sudo が sudo-rs で、R4 の期限付き sudoers（NOTAFTER）を扱えない。既定を sudo.ws へ切り替える（sudo-rs は削除しない）。", "sudo.ws"):
        raise RuntimeError("承認されなかった。sudo は変更していない。同じ入口を再実行すると再開できる")
    if not (os.access("/usr/bin/sudo.ws", os.X_OK) and os.access("/usr/sbin/visudo.ws", os.X_OK)):
        run(["/usr/bin/apt-get", "install", "-y", "-qq", "--no-install-recommends", "sudo"], check=True,
            env={**os.environ, "DEBIAN_FRONTEND": "noninteractive"})
    run(["/usr/bin/update-alternatives", "--set", "sudo", "/usr/bin/sudo.ws"], check=True, stdout=subprocess.DEVNULL)
    if is_rs():
        raise RuntimeError("sudo.ws への切替を確認できない")


def write_record(marker, value, owner):
    """Published whole or not at all: an interruption never leaves a partial record under its name."""
    marker.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    require_intent_directory(marker.parent, owner)
    staged = marker.with_name(marker.name + ".new")
    staged.unlink(missing_ok=True)
    with os.fdopen(os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as handle:
        json.dump(value, handle)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(staged, marker)
    # The rename (and a newly made directory) survives a power loss only once its directory is durable.
    for directory in (marker.parent, marker.parent.parent):
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def unshared_group(group, gid, everyone, member=None):
    """The contract group is this product's only while nothing but its own account (`member`) uses it."""
    return (group.gr_gid == gid and all(name == member for name in group.gr_mem)
            and all(entry.pw_name == member for entry in everyone() if entry.pw_gid == gid))


def require_intent_directory(directory, owner):
    """The record proves provenance only while nobody else can place or replace it."""
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022:
        raise RuntimeError(f"サービスアカウント作成の記録先 {directory} の所有・権限が不正。変更しない")


def account_intent(marker, identity, owner):
    """True only for the root-owned record that this procedure wrote for the same identity before creating anything."""
    if not os.path.lexists(marker.parent):
        return False
    require_intent_directory(marker.parent, owner)
    try:
        info = marker.lstat()
    except FileNotFoundError:
        return False
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o600
            or json.loads(marker.read_text()) != identity):
        raise RuntimeError(f"サービスアカウント作成の記録 {marker} が不正。変更しない")
    return True


def locked_private_home(account, run):
    try:
        info = os.lstat(account.pw_dir)
    except FileNotFoundError:
        return False
    status = run(["/usr/bin/passwd", "--status", "codexia"], capture_output=True, text=True, check=True).stdout.split()
    return (stat.S_ISDIR(info.st_mode) and info.st_uid == account.pw_uid and stat.S_IMODE(info.st_mode) == 0o700
            and status[1:2] == ["L"])


def ensure_service_account(contract_file=None, *, ask=ask, run=subprocess.run, lookup=pwd.getpwnam,
                           marker=ACCOUNT_INTENT, marker_owner=0, service_home=SERVICE_HOME):
    """The service account is created only after approval, only for the contract's uid/gid and name, and never adopted or modified when
    anything else occupies them. An interrupted creation is completed only from this procedure's own root-owned record."""
    contract = json.loads((Path(contract_file) if contract_file else Path(__file__).resolve().parents[3] / "deploy/product-contract.json").read_text())
    uid, gid = contract.get("serviceUid"), contract.get("serviceGid")
    if not isinstance(uid, int) or not isinstance(gid, int):
        raise RuntimeError("product-contract.json のサービスアカウント契約が不正")
    identity = {"uid": uid, "gid": gid}
    resumable = account_intent(marker, identity, marker_owner)

    def find(query, key):
        try:
            return query(key)
        except KeyError:
            return None

    import grp
    account = find(lookup, "codexia")
    if account is not None:
        if (account.pw_uid, account.pw_gid) != (uid, gid) or not account.pw_dir.startswith("/"):
            raise RuntimeError("既存の codexia が product-contract.json と一致しない。変更しない")
        if not resumable:
            if not locked_private_home(account, run):
                raise RuntimeError("既存の codexia はパスワードロックとホーム 0700 を確認できず、この手順の作成途中という記録もない。"
                                   "変更しない。由来を確認して整えた後、同じ入口を再実行する")
            return
        if account.pw_dir != service_home:
            raise RuntimeError(f"作成途中の codexia のホームが {service_home} ではない。変更しない")
    else:
        group = find(grp.getgrnam, "codexia")
        # Only an interrupted creation may have left the contract's group behind, and only while nothing else uses it.
        ours = resumable and group is not None and unshared_group(group, gid, pwd.getpwall)
        occupied = [("uid", find(pwd.getpwuid, uid))]
        if not ours:
            occupied += [("gid", find(grp.getgrgid, gid)), ("グループ名", group)]
        for label, holder in occupied:
            if holder is not None:
                raise RuntimeError(f"契約の{label}が他の主体に使われている。変更しない")
    if not ask(f"Codexia 専用アカウント codexia（uid/gid {uid}/{gid}、パスワードロック）を作成する。", "codexia"):
        raise RuntimeError("承認されなかった。アカウントは作成していない。同じ入口を再実行すると再開できる")
    if not resumable:
        write_record(marker, identity, marker_owner)
    if account is None:
        if find(grp.getgrnam, "codexia") is None:
            run(["/usr/sbin/groupadd", "--gid", str(gid), "codexia"], check=True)
        run(["/usr/sbin/useradd", "--uid", str(uid), "--gid", str(gid), "--no-create-home", "--home-dir", service_home, "--shell", "/bin/bash", "codexia"],
            check=True)
        account = lookup("codexia")
    run(["/usr/bin/passwd", "--lock", "codexia"], check=True, stdout=subprocess.DEVNULL)
    if account.pw_dir != service_home:
        raise RuntimeError(f"codexia のホームが {service_home} ではない。変更しない")
    home = Path(service_home)
    if not os.path.lexists(home):
        home.mkdir(mode=0o700)
    info = home.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (marker_owner, uid):
        raise RuntimeError("codexia のホームが想定外の所有または種類。変更しない")
    os.chown(home, uid, gid)
    os.chmod(home, 0o700)
    if not locked_private_home(account, run):
        raise RuntimeError("codexia のパスワードロックとホーム 0700 を確認できない")
    marker.unlink()


def ensure_linger(*, run=subprocess.run, identity=service_identity):
    """Compatibility helper for uninstall's user-manager verification; host setup owns linger convergence."""
    if not os.path.isdir("/run/systemd/system"):
        return
    service = identity()
    shown = run(["/usr/bin/loginctl", "show-user", service["username"], "--property=Linger", "--value"], capture_output=True, text=True, check=False)
    if shown.stdout.strip() != "yes":
        manager = run(["/usr/bin/systemctl", "is-active", f"user@{service['uid']}.service"], capture_output=True, text=True, timeout=15, check=False)
        if manager.returncode == 0:
            pass
        elif manager.returncode in (3, 4):
            for relative in (".config/containers/systemd", ".config/systemd/user"):
                if os.path.lexists(Path(service["home"]) / relative):
                    raise RuntimeError("既存user unitが停止したまま。uninstall前に明示的な保守が必要")
        else:
            raise RuntimeError("user managerの状態を確認できない")
        run(["/usr/bin/loginctl", "enable-linger", service["username"]], check=True)


def ensure_ansible(*, run=subprocess.run):
    """Ansible comes from the existing checksum-pinned supply mechanism at the version pinned in requirements.txt."""
    requirements = Path(PACKAGE) / "deploy/ansible/requirements.txt"
    pinned = re.search(r"^ansible-core==(\S+)$", requirements.read_text(), re.M)
    if not pinned:
        raise RuntimeError("ansible-core の固定版を特定できない")
    parent = Path("/opt/codexia")
    parent.mkdir(mode=0o755, exist_ok=True)
    info = parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise RuntimeError("Ansible の導入先は root が管理するディレクトリでなければならない")
    environment = parent / "ansible"
    if os.path.lexists(environment):
        info = environment.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError("既存の Ansible 環境の所有・権限が不正")
    playbook = environment / "bin/ansible-playbook"
    expected = f"ansible-playbook [core {pinned[1]}]"
    banner = run([str(playbook), "--version"], capture_output=True, text=True, check=False) if playbook.exists() else None
    if banner is None or banner.returncode != 0 or not banner.stdout.startswith(expected):
        # An interrupted installation or a previous pin: this root-owned environment holds nothing but the pinned supply.
        if os.path.lexists(environment):
            shutil.rmtree(environment)
        run(["/bin/bash", f"{PACKAGE}/scripts/shared/python-env.sh", "create", "python3", str(environment), "-r", str(requirements)], check=True)
        banner = run([str(playbook), "--version"], capture_output=True, text=True, check=True)
    if not banner.stdout.startswith(expected):
        raise RuntimeError("Ansible の version が固定値と一致しない")


def prepare_host():
    """Everything the unprivileged Bootstrap needs before it can start, behind explicit approval. The package install itself changes
    none of this; nothing here is changed before the matching approval."""
    ensure_original_sudo()
    ensure_service_account()
    ensure_ansible()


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
    operation = {"bootstrap": "R4 基盤準備（ホスト設定）", "connector": "Connector の配置と起動"}.get(stage)
    if operation is None:
        return False
    prompt = "1 [中止] / 2 [この内容で実行]（既定: 中止）: "
    print(f"\n一時 sudo の確認（計画承認とは別）\n"
          f"  対象: サービスアカウント codexia\n"
          f"  工程: {operation}\n"
          f"  権限: root への包括 sudo（最大 {TTL_SECONDS // 60} 分、工程終了時に撤去）\n"
          f"{prompt}", end="", file=sys.stderr, flush=True)
    with open("/dev/tty", "rb", buffering=0) as tty:
        while child.poll() is None and not stopping():
            if not select.select([tty], [], [], 0.25)[0]:
                continue
            line = os.read(tty.fileno(), 128)
            # EOF, a partial/overlong line, or interruption is not an approval or a retry.
            if not line.endswith(b"\n") or stopping():
                return False
            if line == b"2\n":
                return True
            if not line.strip() or line == b"1\n" or b"\x1b" in line:
                return False
            print(f"中止は 1 または Enter、実行は 2 と Enter を押してください。\n{prompt}", end="", file=sys.stderr, flush=True)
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
    fd = os.open(LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
            raise RuntimeError("sudo lease lock が不正")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        checked = subprocess.run(["/bin/bash", f"{PACKAGE}/scripts/deployment/package/package-integrity.sh"], check=False)
        if checked.returncode != 0:
            raise RuntimeError("codexia-bootstrap パッケージが未構成・不完全、または整合性を確認できません。APT で署名済みパッケージを再導入してください")
        if os.path.lexists(Path("/") / UNINSTALL_MARKER):
            raise RuntimeError("撤去が途中です。sudo codexia-bootstrap uninstall を完了してください")
        prepare_host()
        service = service_identity()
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
