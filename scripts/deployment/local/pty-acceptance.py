#!/usr/bin/env python3
"""Drive the synthetic Bootstrap adapter in real local PTYs for independent acceptance evidence.

This harness only talks to pty-fixture.mjs, which has its own hard guard and replaces every network/deployment boundary.
It does not connect to a production VM or modify a host. The optional SSH case uses an ephemeral localhost sshd only.
"""
import argparse
import errno
import json
import fcntl
import os
import pty
import re
import select
import signal
import shlex
import socket
import shutil
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ENTRY = ROOT / "scripts/deployment/local/pty-fixture.mjs"
BASE = [
    "plan", "--repository", "yohn-jp/codexia", "--release-dir", "/unused", "--public-origin",
    "https://example.test", "--management-hostname", "ssh.example.test",
]


def cleanup_ok(text):
    """The closing cleanup block reports the credential erase as done and nothing as unknown."""
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)
    compact = re.sub(r"[│\s]+", "", text)  # narrow terminals wrap the framed block
    return "✓済ローカルのCloudflare資格" in compact and "?不明" not in compact


def pty_run(args, *, cols=80, rows=24, term="xterm-256color", extra_env=None, action="select", timeout=12):
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(ROOT)
        env = os.environ.copy()
        env.update({"CODEXIA_PTY_FIXTURE": "1", "TERM": term})
        if extra_env:
            env.update(extra_env)
        os.execvpe("node", ["node", str(ENTRY), *args], env)

    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    initial = termios.tcgetattr(fd)
    output = bytearray()
    picker_sent = False
    invalid_sent = False
    invalid_reprompt_sent = False
    text_invalid_sent = False
    text_valid_sent = False
    resize_done = False
    approval_refused = False
    deadline = time.monotonic() + timeout
    status = None
    eof = False
    while time.monotonic() < deadline and (status is None or not eof):
        if status is None:
            waited, raw_status = os.waitpid(pid, os.WNOHANG)
            if waited:
                status = os.waitstatus_to_exitcode(raw_status)
        if eof:
            if status is None:
                time.sleep(min(0.05, max(0, deadline - time.monotonic())))
            continue
        try:
            readable, _, _ = select.select([fd], [], [], min(0.15, max(0, deadline - time.monotonic())))
            if readable:
                try:
                    chunk = os.read(fd, 65536)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    # Linux reports EIO when the slave closes, before the child may exit.
                    chunk = b""
                if not chunk:
                    eof = True
                    continue
                output.extend(chunk)
                if status is not None:
                    continue  # Drain final output after reaping, without sending input to an exited child.
                seen = bytes(output)
                clear = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", seen)
                clear_text = clear.decode("utf-8", "replace")
                cursor_picker = b"to navigate" in clear
                line_picker = "番号を選択（空欄で取消）".encode() in clear
                picker = cursor_picker or line_picker

                if action == "input-retry" and not text_invalid_sent and "公開 FQDN (example.org)" in clear_text and "公開 FQDN を入力してください" not in clear_text:
                    os.write(fd, b"not-a-url\n")
                    text_invalid_sent = True
                if text_invalid_sent and not text_valid_sent and "公開 FQDN を入力してください" in clear_text:
                    os.write(fd, b"https://example.test\n")
                    text_valid_sent = True

                if action == "interrupt" and picker:
                    os.write(fd, b"\x03")
                    action = "interrupted"
                elif action == "term" and picker:
                    os.kill(pid, signal.SIGTERM)
                    action = "terminated"
                elif action == "hangup" and picker:
                    os.kill(pid, signal.SIGHUP)
                    action = "hungup"
                elif not picker_sent and picker:
                    if line_picker:
                        if action == "invalid-line":
                            if not invalid_sent:
                                os.write(fd, b"9\n")
                                invalid_sent = True
                        elif action == "eof":
                            os.write(fd, b"\x04")
                            picker_sent = True
                        else:
                            os.write(fd, b"1\n")
                            picker_sent = True
                    elif cursor_picker:
                        if action == "invalid-cursor":
                            os.write(fd, b"9")
                            invalid_sent = True
                        if action == "resize" and not resize_done:
                            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, 40, 0, 0))
                            os.kill(pid, signal.SIGWINCH)
                            resize_done = True
                        os.write(fd, b"\x1b[B\r")  # Cancel is intentionally the default focus.
                        picker_sent = True
                if invalid_sent and not invalid_reprompt_sent and "候補番号を入力してください".encode() in seen:
                    os.write(fd, b"1\n")
                    picker_sent = True
                    invalid_reprompt_sent = True
                if action == "refuse" and not approval_refused and ("実行してよいですか".encode() in seen or "変更を許可しますか".encode() in seen):
                    os.write(fd, b"\r")  # both Clack and line-mode confirmation default to No
                    approval_refused = True
        except OSError as error:
            if error.errno != errno.EIO:
                break
            # Input may fail after the slave closes; drain any remaining output.
            continue

    if status is None:
        waited, raw_status = os.waitpid(pid, os.WNOHANG)
        if waited:
            status = os.waitstatus_to_exitcode(raw_status)
    if status is None:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        _, raw_status = os.waitpid(pid, 0)
        status = os.waitstatus_to_exitcode(raw_status)
    try:
        restored = termios.tcgetattr(fd) == initial
    except OSError:
        restored = False
    os.close(fd)
    text = output.decode("utf-8", "replace")
    return {"status": status, "text": text, "picker_sent": picker_sent, "invalid_sent": invalid_sent,
            "resize_done": resize_done, "approval_refused": approval_refused, "termios_restored": restored,
            "text_invalid_sent": text_invalid_sent, "text_valid_sent": text_valid_sent}


def run_smoke():
    results = []
    for cols in (40, 80, 120, 160):
        result = pty_run(BASE, cols=cols, action="select")
        # The first run also reports why the CLI stopped before any operator input (for example a missing argument).
        assert result["status"] == 0 and "経路: R4 基盤準備" in result["text"], (
            f"{cols}-column plan failed with exit {result['status']}:\n{result['text'][-2000:]}")
        assert result["picker_sent"] and cleanup_ok(result["text"])
        assert "[?25h" in result["text"], f"cursor was not made visible again at {cols} columns"
        assert result["termios_restored"], "terminal mode changed after selection"
        results.append(f"PTY width={cols}: pass; cursor and terminal mode restored")

    resized = pty_run(BASE, cols=80, action="resize")
    assert resized["status"] == 0 and resized["resize_done"] and "経路: R4 基盤準備" in resized["text"]
    results.append("PTY resize 80→40 while selector open: pass")

    invalid_key = pty_run(BASE, action="invalid-cursor")
    assert invalid_key["status"] == 0 and invalid_key["invalid_sent"] and "経路: R4 基盤準備" in invalid_key["text"]
    results.append("PTY invalid cursor key while menu open: ignored; operator can still select")

    args_without_origin = [arg for index, arg in enumerate(BASE) if arg != "--public-origin" and
                           (index == 0 or BASE[index - 1] != "--public-origin")]
    text_retry = pty_run(args_without_origin, term="dumb", action="input-retry")
    assert text_retry["status"] == 0 and text_retry["text_invalid_sent"] and text_retry["text_valid_sent"]
    assert "公開 FQDN を入力してください" in text_retry["text"] and "経路: R4 基盤準備" in text_retry["text"]
    results.append("TERM=dumb text validation: invalid origin explained and re-prompted")

    line = pty_run(BASE, cols=40, rows=24, term="dumb", extra_env={"NO_COLOR": "1"}, action="invalid-line")
    assert line["status"] == 0 and line["invalid_sent"] and line["picker_sent"]
    assert "候補番号を入力してください" in line["text"] and "経路: R4 基盤準備" in line["text"]
    assert "\x1b[" not in line["text"], "TERM=dumb + NO_COLOR emitted cursor/color controls"
    results.append("TERM=dumb + NO_COLOR: invalid number re-prompted in line mode; no ANSI controls")

    device = pty_run(BASE, extra_env={"CODEXIA_PTY_FIXTURE_DEVICE_FLOW": "1"})
    clear_device = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", device["text"])
    device_lines = clear_device.splitlines()
    device_at = device_lines.index("Cloudflare 本人認証（Device Flow）")
    assert device["status"] == 0 and device["picker_sent"]
    assert device_lines[device_at + 2].startswith("URL") and device_lines[device_at + 3].startswith("https://example.test/device")
    assert device_lines[device_at + 5] == "認証コード" and device_lines[device_at + 6] == "ABCD-EFGH"
    assert device_lines[device_at + 8] == "期限" and "あと" in device_lines[device_at + 9]
    assert "承認する場合は" not in clear_device and "\x1b[2J" not in device["text"]
    results.append("Synthetic Device Flow display: URL, code, expiry separated; control injection neutralized")

    for profile in ("15;0", "0;15"):
        colored = pty_run(BASE, extra_env={"FORCE_COLOR": "1", "COLORFGBG": profile})
        assert colored["status"] == 0 and "経路: R4 基盤準備" in colored["text"] and "\x1b[" in colored["text"]
    results.append("PTY ANSI presentation under light/dark COLORFGBG profiles: pass")

    noninteractive_args = [*BASE, "--non-interactive", "--author-policy-id", "11111111-1111-4111-8111-111111111111", "--team-name", "team"]
    noninteractive_env = os.environ.copy()
    noninteractive_env["CODEXIA_PTY_FIXTURE"] = "1"
    noninteractive = subprocess.run(["node", str(ENTRY), *noninteractive_args], cwd=ROOT, env=noninteractive_env,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False)
    noninteractive_text = noninteractive.stdout.decode("utf-8", "replace")
    assert noninteractive.returncode == 0 and "経路: R4 基盤準備" in noninteractive_text
    assert "\x1b[" not in noninteractive_text and "token-observation" not in noninteractive_text
    results.append("Redirected non-interactive plan: pass; no cursor/color controls or fixture token")

    refusal = pty_run(["run", *BASE[1:]], action="refuse")
    assert refusal["status"] == 2 and refusal["approval_refused"]
    assert "この段階の変更は行っていません" in refusal["text"] and cleanup_ok(refusal["text"])
    results.append("PTY default-No refusal: stopped before change; cleanup VERIFIED")

    eof = pty_run(BASE, term="dumb", action="eof")
    assert eof["status"] == 2 and eof["picker_sent"] and cleanup_ok(eof["text"])
    results.append("TERM=dumb EOF at candidate prompt: cancelled with cleanup")

    cancelled = pty_run(BASE, action="interrupt")
    assert cancelled["status"] == 130 and cleanup_ok(cancelled["text"])
    results.append("PTY Ctrl+C during candidate selection: cancelled with cleanup")

    for action, signame in (("term", "SIGTERM"), ("hangup", "SIGHUP")):
        interrupted = pty_run(BASE, action=action)
        assert interrupted["status"] == 130 and cleanup_ok(interrupted["text"]), (
            f"{signame} cleanup failed with exit {interrupted['status']}:\n{interrupted['text'][-2000:]}")
        results.append(f"PTY {signame} during candidate selection: cancelled with cleanup")

    return results


def run_ssh_smoke():
    """Use an ephemeral sshd bound only to loopback; terminate the SSH channel at the active selector."""
    with tempfile.TemporaryDirectory(prefix="codexia-pty-ssh-") as directory:
        tmp = Path(directory)
        host_key = tmp / "host_key"
        client_key = tmp / "client_key"
        authorized_keys = tmp / "authorized_keys"
        receipt = tmp / "fixture-receipt.json"
        signal_record = tmp / "fixture-signal.txt"
        sshd_config = tmp / "sshd_config"
        sshd_log = tmp / "sshd.log"
        known_hosts = tmp / "known_hosts"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(host_key)], check=True)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(client_key)], check=True)
        authorized_keys.write_text((tmp / "client_key.pub").read_text(), encoding="utf-8")
        os.chmod(authorized_keys, 0o600)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        known_hosts.write_text(f"[127.0.0.1]:{port} " + (tmp / "host_key.pub").read_text(), encoding="utf-8")
        user = os.environ.get("USER") or Path.home().name
        sshd_config.write_text("\n".join([
            f"Port {port}", "ListenAddress 127.0.0.1", "AddressFamily inet", f"HostKey {host_key}",
            f"PidFile {tmp / 'sshd.pid'}", f"AuthorizedKeysFile {authorized_keys}", "StrictModes no",
            "PasswordAuthentication no", "PubkeyAuthentication yes", "PermitRootLogin no", "UsePAM no",
            "AllowAgentForwarding no", "AllowTcpForwarding no", "X11Forwarding no", f"AllowUsers {user}",
        ]) + "\n", encoding="utf-8")
        with sshd_log.open("wb") as log:
            daemon = subprocess.Popen(["/usr/sbin/sshd", "-D", "-f", str(sshd_config)], stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if daemon.poll() is not None:
                    raise RuntimeError(f"ephemeral sshd failed: {sshd_log.read_text(encoding='utf-8', errors='replace')}")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                        break
                except OSError:
                    time.sleep(0.05)
            else:
                raise RuntimeError("ephemeral sshd did not listen on loopback")

            remote = ["env", "CODEXIA_PTY_FIXTURE=1", f"CODEXIA_PTY_FIXTURE_RECEIPT={receipt}", "TERM=xterm-256color",
                      f"CODEXIA_PTY_FIXTURE_SIGNAL={signal_record}",
                      shutil.which("node"), str(ENTRY), *BASE]
            command = "cd " + shlex.quote(str(ROOT)) + " && exec " + " ".join(map(shlex.quote, remote))
            ssh_args = ["ssh", "-tt", "-i", str(client_key), "-p", str(port), "-o", "BatchMode=yes", "-o", "LogLevel=ERROR",
                        "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={known_hosts}", f"{user}@127.0.0.1", command]
            pid, fd = pty.fork()
            if pid == 0:
                env = os.environ.copy()
                env["TERM"] = "xterm-256color"
                os.execvpe("ssh", ssh_args, env)
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
            output = bytearray()
            disconnected = False
            status = None
            end = time.monotonic() + 10
            while time.monotonic() < end:
                readable = []
                if fd is not None:
                    readable, _, _ = select.select([fd], [], [], 0.15)
                else:
                    time.sleep(0.15)
                if readable:
                    try:
                        chunk = os.read(fd, 65536)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output.extend(chunk)
                    clear = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output)
                    if not disconnected and b"to navigate" in clear:
                        # Close the actual client connection while the remote waits in a safe selector.
                        os.kill(pid, signal.SIGTERM)
                        disconnected = True
                waited, raw_status = os.waitpid(pid, os.WNOHANG)
                if waited:
                    status = os.waitstatus_to_exitcode(raw_status)
                    break
            if status is None:
                os.kill(pid, signal.SIGKILL)
                _, raw_status = os.waitpid(pid, 0)
                status = os.waitstatus_to_exitcode(raw_status)
            text = output.decode("utf-8", "replace")
            if not disconnected:
                raise AssertionError(f"SSH disconnect was not observed: {text[-1000:]}")
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not receipt.exists():
                time.sleep(0.05)
            if not receipt.exists():
                signal_name = signal_record.read_text(encoding="utf-8").strip() if signal_record.exists() else "no signal observed"
                raise AssertionError(f"SSH disconnect did not produce a cleanup receipt ({signal_name})")
            result = json.loads(receipt.read_text(encoding="utf-8"))
            if not result["fixtureDirectoryRemoved"] or result["exitCode"] not in (2, 130):
                raise AssertionError(f"SSH disconnect cleanup failed: {result}")
            cleanup = [record[0] for record in result["calls"]]
            assert "cf.close" in cleanup and "credentialStore.remove" in cleanup, "session or credential cleanup did not run"
            return "localhost SSH PTY disconnect: synthetic credential cleanup receipt VERIFIED"
        finally:
            daemon.terminate()
            try:
                daemon.wait(timeout=2)
            except subprocess.TimeoutExpired:
                daemon.kill()
                daemon.wait(timeout=2)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--ssh", action="store_true", help="also run a local-only SSH PTY smoke case")
    args = parser.parse_args()
    for result in run_smoke():
        print(result)
    if args.ssh:
        print(run_ssh_smoke())
