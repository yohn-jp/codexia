#!/usr/bin/env python3
"""Root entry of `sudo codexia-bootstrap uninstall`. Cloudflare resources are deleted by the unprivileged Bootstrap
(uninstall.mjs); the VM side is removed here only after that process reports an approved completion. Anything that cannot
be proven (ownership, a stopped unit, a mount boundary, the management path) stops the removal."""
import fcntl
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import grp
import shutil
import signal
import stat
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("privilege_supervisor", HERE / "privilege-supervisor.py")
supervisor = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(supervisor)

USAGE = """使い方: sudo codexia-bootstrap uninstall [run と同じ対象指定オプション]
Cloudflare の専用資源と、VM 内の Codexia（DB・原稿・秘密・State・VM 内バックアップ）を削除します。元に戻せません。
撤去対象の Cloudflare Tunnel 経由の SSH からは実行できません。"""
CONNECTOR = "codexia-cloudflared.service"
UNITS = (CONNECTOR, "codexia-api.socket", "codexia-api-gate.service")
# Product-named, root-owned paths. /usr/bin/cloudflared is not here: an OS package or another service may share it.
# The state directory goes last: it holds the record of an interrupted removal.
PATHS = (
    "etc/systemd/system/codexia-cloudflared.service",
    "usr/local/lib/systemd/system/codexia-api.socket",
    "usr/local/lib/systemd/system/codexia-api-gate.service",
    "usr/local/sbin/codexia-api-gate",
    "etc/sudoers.d/codexia-api-gate",
    "etc/sudoers.d/codexia-bootstrap",
    "etc/codexia",
    "opt/codexia",
    "var/lib/codexia-origin",
    "var/lib/codexia-bootstrap",
)
HOME = "home/codexia"
# Only a disk of this machine is deleted from; a network or unknown filesystem may be shared with others.
LOCAL_FILESYSTEMS = ("ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs")


def refuse(reason):
    raise RuntimeError(f"{reason}。安全を確認できないため停止した")


def find(query, key):
    try:
        return query(key)
    except KeyError:
        return None


def contract_identity():
    contract = json.loads((HERE.parents[2] / "deploy/product-contract.json").read_text())
    return contract["serviceUid"], contract["serviceGid"]


def owned_account(root, run, lookup, identity, group=grp.getgrnam, everyone=pwd.getpwall):
    """The account is removed only when it is the product's own: contract uid/gid, the fixed home, locked and private."""
    account = find(lookup, "codexia")
    home = root / HOME
    shared = find(group, "codexia")
    if shared is not None and not supervisor.unshared_group(shared, identity[1], everyone, member="codexia"):
        refuse("codexia グループを他の利用者が使っているか、gid が製品契約と一致しない")
    if account is None:
        if os.path.lexists(home) and os.lstat(home).st_uid != identity[0]:
            refuse(f"{home} がこの製品のサービスアカウントの所有ではない")
        return None
    if (account.pw_uid, account.pw_gid) != identity or account.pw_dir != str(home):
        refuse("codexia アカウントの uid/gid かホームが製品契約と一致しない")
    if os.path.lexists(home) and not supervisor.locked_private_home(account, run):
        refuse("codexia アカウントのパスワードロックとホーム 0700 を確認できない")
    return account


def require_no_mounts(root, mountinfo):
    """A mount inside a removed tree (an NFS or SSHFS backup destination, a shared disk) is never traversed, and the
    filesystem that holds a tree (an NFS /home) must be a local disk."""
    mounts = []
    for line in mountinfo().splitlines():
        if line.strip():
            fields = line.split()
            mounts.append((fields[4].encode().decode("unicode_escape"), fields[fields.index("-") + 1]))
    for target in (root / name for name in (HOME, *PATHS)):
        base = str(target)
        inside = sorted(point for point, _ in mounts if point == base or point.startswith(base + "/"))
        if inside:
            refuse(f"削除対象の中にマウントがある（{', '.join(inside)}）。外してから再実行する")
        if any(parent.is_symlink() for parent in target.parents if parent.is_relative_to(root) and parent != root):
            refuse(f"{target} の親がシンボリックリンクである")
        # The longest mount point above the target holds it; a later entry on the same point hides the earlier one.
        holding = [(len(point), index, kind) for index, (point, kind) in enumerate(mounts)
                   if base.startswith(point.rstrip("/") + "/")]
        if not holding or max(holding)[2] not in LOCAL_FILESYSTEMS:
            refuse(f"{target} を保持する filesystem がこの VM のローカルディスクと確認できない")


def inspect_vm(root, mountinfo=None, system_owner=0):
    """What can be known without changing anything, checked before the Cloudflare half and again before removal."""
    require_no_mounts(root, mountinfo or read_mountinfo)
    for name in PATHS:
        path = root / name
        if os.path.lexists(path) and os.lstat(path).st_uid != system_owner:
            refuse(f"{path} が root の所有ではなく、この製品が配置したものと確認できない")


def inactive(unit, run):
    """Positive evidence only: a failed or unreadable observation is not a stopped unit."""
    shown = run(["/usr/bin/systemctl", "show", unit, "--property=ActiveState", "--value"],
                capture_output=True, text=True, check=False)
    return shown.returncode == 0 and shown.stdout.strip() in ("inactive", "failed")


def stop_unit(unit, run):
    # An absent unit makes `disable` fail; only the state observed afterwards decides.
    run(["/usr/bin/systemctl", "disable", "--now", unit], check=False, stderr=subprocess.DEVNULL)
    if not inactive(unit, run):
        refuse(f"{unit} の停止を確認できない")


def end_processes(uid, run):
    """SIGKILL is asynchronous: wait, within a bound, until the account is observed to have no process left."""
    for _ in range(100):
        run(["/usr/bin/pkill", "-KILL", "-u", str(uid)], check=False)
        found = run(["/usr/bin/pgrep", "-u", str(uid)], check=False, stdout=subprocess.DEVNULL).returncode
        if found == 1:
            return
        if found != 0:
            break
        time.sleep(0.1)
    refuse("サービスアカウントのプロセスが残っていないことを確認できない")


def read_mountinfo():
    return Path("/proc/self/mountinfo").read_text()


def remove_vm(root, run, lookup=pwd.getpwnam, group=grp.getgrnam, identity=None, mountinfo=None, system_owner=0,
              everyone=pwd.getpwall):
    identity = identity or contract_identity()
    account = owned_account(root, run, lookup, identity, group, everyone)
    inspect_vm(root, mountinfo, system_owner)
    for unit in UNITS:
        stop_unit(unit, run)
    if account is not None:
        run(["/usr/bin/loginctl", "disable-linger", "codexia"], check=False)
        run(["/usr/bin/loginctl", "terminate-user", "codexia"], check=False, stderr=subprocess.DEVNULL)
        stop_unit_of_user = f"user@{account.pw_uid}.service"
        run(["/usr/bin/systemctl", "stop", stop_unit_of_user], check=False, stderr=subprocess.DEVNULL)
        if not inactive(stop_unit_of_user, run):
            refuse(f"{stop_unit_of_user} の停止を確認できない")
        end_processes(account.pw_uid, run)
    inspect_vm(root, mountinfo, system_owner)
    if account is not None:
        # The home holds the rootless Podman volumes, secrets, images, Quadlets, State and local backups.
        run(["/usr/sbin/userdel", "--remove", "codexia"], check=True)
    if find(group, "codexia") is not None and find(group, "codexia").gr_gid == identity[1]:
        run(["/usr/sbin/groupdel", "codexia"], check=True)
    for name in (HOME, *PATHS):
        path = root / name
        if not os.path.lexists(path):
            continue
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()
    run(["/usr/bin/systemctl", "daemon-reload"], check=True)


def remaining(root, lookup=pwd.getpwnam):
    return find(lookup, "codexia") is not None or any(os.path.lexists(root / name) for name in (HOME, *PATHS))


def process_environment(pid):
    return Path(f"/proc/{pid}/environ").read_bytes()


def process_stat(pid):
    """(command name, parent pid) as the kernel reports them."""
    head, tail = Path(f"/proc/{pid}/stat").read_bytes().rsplit(b")", 1)
    return head.split(b"(", 1)[1].decode(errors="replace"), int(tail.split()[1])


def process_chain(start, stat_of=process_stat):
    chain = []
    while start > 1:
        name, parent = stat_of(start)
        chain.append((start, name))
        start = parent
    return chain


def process_variables(pid, environment=process_environment):
    return dict(entry.split(b"=", 1) for entry in environment(pid).split(b"\0") if b"=" in entry)


def cloudflare_ssh_peer(connection, run=subprocess.run):
    """Identify the actual local TCP peer, not just a loopback address or an inherited SSH variable."""
    try:
        client, client_port, server, server_port = connection.split()
        client, server = ipaddress.ip_address(client), ipaddress.ip_address(server)
        client = getattr(client, "ipv4_mapped", None) or client
        server = getattr(server, "ipv4_mapped", None) or server
        if not client.is_loopback or not server.is_loopback:
            return False
        client_port, server_port = int(client_port), int(server_port)
        if not (0 < client_port < 65536 and 0 < server_port < 65536):
            return False
        connector = run(["/usr/bin/systemctl", "show", CONNECTOR, "--property=MainPID", "--value"],
                        capture_output=True, text=True, timeout=5, check=False)
        if connector.returncode != 0 or int(connector.stdout.strip()) <= 1:
            return False
        pid = int(connector.stdout.strip())
        source = f"[{client}]" if client.version == 6 else str(client)
        destination = f"[{server}]" if server.version == 6 else str(server)
        peer = run(["/usr/bin/ss", "-Htnp", "state", "established",
                    f"src {source} and sport = :{client_port} and dst {destination} and dport = :{server_port}"],
                   capture_output=True, text=True, timeout=5, check=False)
        return peer.returncode == 0 and re.search(rf"pid={pid},", peer.stdout) is not None
    except (OSError, subprocess.SubprocessError, ValueError):
        return False


def process_input_device(pid):
    info = Path(f"/proc/{pid}/fd/0").stat()
    return info.st_rdev if stat.S_ISCHR(info.st_mode) else None


def tmux_clients(chain, run=subprocess.run):
    """Only consult a real pane's attached clients, as the server's own user; never its stale SSH environment."""
    try:
        index = next(i for i, (_, name) in enumerate(chain) if name.startswith("tmux"))
        if index == 0:
            return []
        server, pane = chain[index][0], chain[index - 1][0]
        # sudo can allocate a separate PTY. Inspect its invoking process, not its terminal proxy.
        caller = next((pid for pid, name in chain[1:index] if name != "sudo"), pane)
        device = process_input_device(caller)
        if device is None or device != process_input_device(pane):
            return []  # e.g. Claude Remote Control's own process/PTY inside a tmux-hosted agent
        socket, server_id, _ = process_variables(pane)[b"TMUX"].decode().rsplit(",", 2)
        account = pwd.getpwuid(Path(f"/proc/{server}").stat().st_uid)
        info = Path(socket).lstat()
        if (int(server_id) != server or account.pw_name != os.environ.get("SUDO_USER")
                or not stat.S_ISSOCK(info.st_mode) or info.st_uid != account.pw_uid):
            return []
        # A pane may have moved to another session or be linked into several. Query current membership,
        # not the session ID inherited when the shell was started.
        result = run(["/usr/bin/setpriv", f"--reuid={account.pw_uid}", f"--regid={account.pw_gid}", "--init-groups",
                      "/usr/bin/tmux", "-S", socket, "list-panes", "-a",
                      "-F", "pane #{pane_pid} #{session_id} #{pane_tty}", ";", "list-clients",
                      "-F", "client #{client_pid} #{session_id}"],
                     capture_output=True, text=True, timeout=5, check=False)
        if result.returncode != 0:
            return []
        rows = [line.split() for line in result.stdout.splitlines()]
        sessions = set()
        for row in rows:
            if len(row) == 4 and row[:2] == ["pane", str(pane)]:
                tty = Path(row[3]).stat()
                if stat.S_ISCHR(tty.st_mode) and tty.st_rdev == device:
                    sessions.add(row[2])
        return [int(row[1]) for row in rows if len(row) == 3 and row[0] == "client"
                and row[1].isdecimal() and row[2] in sessions]
    except (KeyError, OSError, StopIteration, ValueError, subprocess.SubprocessError):
        return []


def refuse_cloudflare_ssh(start=None, environment=process_environment, stat_of=process_stat,
                         peer=cloudflare_ssh_peer, clients=tmux_clients):
    """Refuse an observed dependency on the connector that will be stopped, not a terminal or agent type."""
    def through_connector(chain):
        for index, (_, name) in enumerate(chain):
            if name in ("sshd", "sshd-session") and index > 0:
                try:
                    connection = process_variables(chain[index - 1][0], environment).get(b"SSH_CONNECTION", b"")
                    return peer(connection.decode())
                except (OSError, ValueError):
                    return False
        return False

    try:
        chain = process_chain(start or os.getpid(), stat_of)
        for _, name in chain:
            if name.startswith("tmux"):
                attached = clients(chain)
                # If there is an independent client, the session remains reachable after the connector stops.
                dependent = bool(attached) and all(through_connector(process_chain(pid, stat_of)) for pid in attached)
                break
            if name.lower() == "screen":
                # A server's original connection is not evidence of the current attachment.
                dependent = False
                break
            if name in ("sshd", "sshd-session"):
                dependent = through_connector(chain)
                break
        else:
            dependent = False
    except (OSError, ValueError, IndexError):
        dependent = False
    if dependent:
        refuse("撤去対象の Cloudflare Tunnel 経由の SSH です。別の接続経路から実行する")


def hold_host_lock(account, run):
    """The deployment's own host lock, held by this parent for the whole removal and shared with the child."""
    directory = Path(account.pw_dir) / ".local/state/codexia-deploy"
    drop = ["/usr/bin/setpriv", f"--reuid={account.pw_uid}", f"--regid={account.pw_gid}", "--init-groups"]
    previous = os.umask(0o077)
    try:
        run(drop + ["/usr/bin/mkdir", "-p", str(directory)], check=True)
        run(drop + ["/usr/bin/touch", str(directory / "host.lock")], check=True)
    finally:
        os.umask(previous)
    fd = os.open(directory / "host.lock", os.O_WRONLY | os.O_NOFOLLOW)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != account.pw_uid or stat.S_IMODE(info.st_mode) != 0o600:
        os.close(fd)
        refuse("host lock が不正")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        refuse("別の配備・復旧操作が host lock を保持している")
    return fd


def delete_cloudflare(args, lock_fd, *, run=subprocess.run, launch=subprocess.Popen):
    """Run the unprivileged half. It asks for `S` (stop the connector) and reports `D` (approved and finished). Returns
    the exit status and whether `D` arrived: an exit status alone never authorises the VM removal."""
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
    env = {**supervisor.service_environment(service), "CODEXIA_LEASE_REQUEST_FD": str(req_w),
           "CODEXIA_LEASE_RESPONSE_FD": str(res_r), "CODEXIA_UNINSTALL_LOCK_FD": str(lock_fd)}
    done = False
    try:
        child = launch(drop + [f"{supervisor.PACKAGE}/node/bin/node",
                               f"{supervisor.PACKAGE}/scripts/deployment/local/bootstrap.mjs", "uninstall", *args],
                       cwd=service["home"], env=env, pass_fds=(req_w, res_r, lock_fd))
        os.close(req_w)
        os.close(res_r)
        req_w = res_r = None
        while request := os.read(req_r, 1):
            if request == b"S":
                run(["/usr/bin/systemctl", "stop", CONNECTOR], check=False)
                os.write(res_w, b"Y" if inactive(CONNECTOR, run) else b"N")
            elif request == b"D":
                done = True
                os.write(res_w, b"Y")
            else:
                refuse("不正な要求")
        child.wait()
        return child.returncode if child.returncode >= 0 else 128 - child.returncode, done
    finally:
        for fd in (req_r, req_w, res_r, res_w):
            if fd is not None:
                os.close(fd)


def uninstall(args, *, root=Path("/"), run=subprocess.run, ask=supervisor.ask, lookup=pwd.getpwnam,
              cloudflare=delete_cloudflare, lock=hold_host_lock, identity=None, path_check=refuse_cloudflare_ssh,
              remove=remove_vm, inspect=inspect_vm, owner=0, group=grp.getgrnam, everyone=pwd.getpwall):
    if "-h" in args or "--help" in args:
        print(USAGE)
        return 0
    marker = root / supervisor.UNINSTALL_MARKER
    if not remaining(root, lookup):
        print("撤去するものはありません。", file=sys.stderr)
        return 0
    identity = identity or contract_identity()
    account = owned_account(root, run, lookup, identity, group, everyone)
    path_check()
    target = {"uid": identity[0], "gid": identity[1]}
    # The record of an interrupted removal is trusted only under the same rules as the account creation record.
    interrupted = supervisor.account_intent(marker, target, owner)
    # Without the account and its home the State cannot be observed, so what is left is not proven removable.
    if not interrupted and (not os.path.isdir(account.pw_dir) if account else os.path.lexists(root / HOME)):
        refuse(f"サービスアカウントとホーム {root / HOME} の片方だけがある。State と Cloudflare 資源の有無を確認できない")
    inspect(root)
    lock_fd = None
    try:
        if account is not None and os.path.isdir(account.pw_dir):
            lock_fd = lock(account, run)
        if not interrupted and lock_fd is not None:
            status, done = cloudflare(args, lock_fd)
            if status != 0:
                return status
            if not done:
                print("撤去の承認と完了を確認できないため、VM 内は削除していません。", file=sys.stderr)
                return 3
        # Without a completed Cloudflare half in this run, the operator approves the VM removal here.
        elif not ask(("中断した撤去を続けます。" if interrupted else
                      "サービスアカウントがないため Cloudflare は確認しません（専用資源が残っている場合があります）。")
                     + "VM に残る Codexia のデータ・ファイル・アカウントを削除します。", "uninstall"):
            refuse("承認されなかった")
        supervisor.write_record(marker, target, owner)
        remove(root, run, lookup, identity=identity)
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
    print("撤去しました。パッケージは sudo apt purge codexia-bootstrap で削除できます。"
          "VM 外のバックアップ、age 鍵、/usr/bin/cloudflared、OS の依存パッケージは残しています。", file=sys.stderr)
    return 0


def main(args):
    # Help never takes a lock, reads state or starts the child.
    if "-h" in args or "--help" in args:
        return uninstall(args)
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
        return uninstall(args)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError) as error:
        print(f"uninstall: {error}", file=sys.stderr)
        sys.exit(3)
