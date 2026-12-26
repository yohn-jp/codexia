#!/usr/bin/env python3
"""Scripted operator for the synthetic first-deployment journey (pty-journey.fixture.mjs) in a real local PTY.

Each step waits for a pattern in the output produced since the previous step, then types. The transcript (ANSI removed,
typed echo collapsed) is written to the given file. Synthetic fixture only: no network, VM or production system.
"""
import json, os, pty, re, select, signal, struct, fcntl, termios, time, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ENTRY = ROOT / "scripts/deployment/local/pty-journey.fixture.mjs"
ANSI = rb"\x1b\[[0-?]*[ -/]*[@-~]"

def clean(raw: bytes) -> str:
    text = re.sub(ANSI, b"", raw).decode("utf-8", "replace").replace("\r", "")
    return re.sub(r"(?:│\s+[^\n]*█)+", "│  [入力中]", text)

def run(steps, *, cols=80, rows=50, env=None, term="xterm-256color", timeout=30):
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(ROOT)
        e = os.environ.copy(); e.update({"CODEXIA_PTY_FIXTURE": "1", "TERM": term}); e.update(env or {})
        os.execvpe("node", ["node", str(ENTRY)], e)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        return drive(pid, fd, steps, timeout)
    finally:
        try:
            if not os.waitpid(pid, os.WNOHANG)[0]:
                kill_and_reap(pid)
        except ChildProcessError:
            pass  # drive already reaped the child.
        finally:
            os.close(fd)


def kill_and_reap(pid):
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


def drive(pid, fd, steps, timeout):
    buf = b""; mark = 0; status = None; trace = []
    def pump(wait=0.2):
        nonlocal buf
        ready, _, _ = select.select([fd], [], [], wait)
        if ready:
            try: chunk = os.read(fd, 65536)
            except OSError: return False
            if not chunk: return False
            buf += chunk
        return True
    alive = True
    for pattern, keys in steps:
        deadline = time.monotonic() + timeout; found = False
        while time.monotonic() < deadline and alive:
            alive = pump()
            visible = re.sub(ANSI, b"", buf[mark:]).decode("utf-8", "replace")
            # Narrow PTYs wrap the prompt across rows with a continuation gutter.
            prompt_text = re.sub(r"\r?\n│ *", "", visible)
            if re.search(pattern, prompt_text.replace("\r", "").replace("\n", "")):
                found = True; break
        trace.append((pattern[:40], found))
        if not found: break
        # The visible approval choices are emitted by the active input prompt.
        # Advance the transcript boundary before sending input for that prompt.
        mark = len(buf)
        for key in keys:
            os.write(fd, key.encode("latin-1").decode("unicode_escape").encode("latin-1") if key.isascii() else key.encode())
    end = time.monotonic() + timeout
    while (remaining := end - time.monotonic()) > 0:
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status = os.waitstatus_to_exitcode(st)
            break
        if alive:
            alive = pump(min(0.2, remaining))
        else:
            # Closing the terminal does not prove the process has exited.
            time.sleep(min(0.01, remaining))
    if status is None:
        status = kill_and_reap(pid)
    # Preserve pending output without waiting for a terminal that has already closed.
    while alive and time.monotonic() < end and select.select([fd], [], [], 0)[0]:
        alive = pump(0)
    return status, clean(buf), trace

POLICY = (r"共有Allow policyの選択.*to navigate|policy.*to navigate", [])
def yes(title):
    return (title + r"(を実行)?してよいですか？.*中止する.*この内容で実行する", ["\\x1b[B", "\\r"])

NORMAL = [yes("R4 基盤準備"), yes("connector をこの VM に配置して起動"), yes("R5 Frontend の初回公開"), yes("R5 Owner 登録の引渡し"), ("登録を完了しましたか？.*中止する.*この内容で実行する", ["\\x1b[B", "\\r"]), yes("R5 Owner 有効化の準備"), yes("R6 Backend の有効化"), ("次のパスをインターネットに公開しますか？.*中止する.*この内容で実行する", ["\\x1b[B", "\\r"])]

if __name__ == "__main__":
    cols = int(sys.argv[1]); name = sys.argv[2]; out = sys.argv[3]
    scenarios = {
        # normal: every approval granted, Owner registers during the same run
        "normal": (NORMAL, {"JOURNEY_NORMAL": "1"}),
        # refuse the first approval: nothing is changed
        "refuse": ([(NORMAL[0][0], ["\\r"])], {}),
        # Ctrl+C at the first approval: the stop request makes the run 130 (never the refusal's 2)
        "ctrlc": ([(NORMAL[0][0], ["\\x03"])], {}),
        # the Ansible stage fails after the approved R4: structured failure and resumable stop (exit 1)
        "failure": (NORMAL[:1], {"JOURNEY_FAIL_CONNECTOR": "1"}),
    }
    # The exit contract: 0 established, 1 failed, 2 safe stop (explicit refusal), 130 interrupted.
    expected = {"normal": 0, "refuse": 2, "ctrlc": 130, "failure": 1}
    steps, env = scenarios[name]
    status, text, trace = run(steps, cols=cols, env=env)
    Path(out).write_text(text)
    print(json.dumps({"scenario": name, "cols": cols, "status": status, "steps": trace}, ensure_ascii=False))
    if status != expected[name] or not all(found for _, found in trace):
        sys.exit(f"journey {name}: expected exit {expected[name]} with every step matched, got {status} {trace}")
