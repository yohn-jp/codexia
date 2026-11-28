"""Exercise the production Quadlet file admission on an isolated controller/target."""

import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from time import monotonic_ns

import yaml

ROOT = Path(__file__).resolve().parents[2]
TASKS = "deploy/ansible/verify-deploy-base-runtime.yml"
MODULE = "deploy/ansible/library/codexia_quadlet_checksums.py"
NAMES = ("codexia.network", "codexia-data.network", "codexia-postgres.volume",
         "codexia-data.volume", "codexia-history.volume", "codexia-db.container")


def playbook(directory, ref, quadlets):
    def source(path):
        if ref:
            return subprocess.check_output(["git", "show", f"{ref}:{path}"], cwd=ROOT)
        return (ROOT / path).read_bytes()

    tasks = yaml.safe_load(source(TASKS))
    stop = next(i for i, task in enumerate(tasks) if task["name"] == "Read the generated PostgreSQL service origin")
    prefix = tasks[:stop]
    assert prefix and all("name" in task for task in prefix)
    directory.mkdir()
    module_source = None
    if any("codexia_quadlet_checksums" in task for task in prefix):
        module_source = source(MODULE)
        (directory / "library").mkdir()
        (directory / "library" / Path(MODULE).name).write_bytes(module_source)
    play = directory / "site.yml"
    play.write_text(json.dumps([{"hosts": "localhost", "gather_facts": False, "tasks": prefix,
                                 "vars": {"repo_root": str(ROOT), "quadlet_dir": str(quadlets),
                                          "ansible_python_interpreter": sys.executable}}]))
    return play, [task["name"] for task in prefix], (prefix, module_source)


def snapshot(paths):
    result = []
    for path in paths:
        try:
            info = path.lstat()
        except FileNotFoundError:
            result.append(None)
            continue
        content = None
        if stat.S_ISREG(info.st_mode):
            content = path.read_bytes()
        elif stat.S_ISLNK(info.st_mode):
            content = os.readlink(path)
        result.append((info.st_mode, info.st_ino, info.st_mtime_ns, content))
    return result


def run(case, paths, label, failure=None, strategy="linear"):
    play, names, _ = case
    env = {**os.environ, "ANSIBLE_STRATEGY": strategy, "ANSIBLE_NOCOLOR": "1",
           "ANSIBLE_CALLBACK_PLUGINS": str(ROOT / "deploy/ansible/callback_plugins"),
           "ANSIBLE_CALLBACKS_ENABLED": "codexia_profile"}
    if strategy == "mitogen_linear":
        import ansible_mitogen
        env["ANSIBLE_STRATEGY_PLUGINS"] = str(Path(ansible_mitogen.__file__).parent / "plugins/strategy")
    before = snapshot(paths)
    started = monotonic_ns()
    result = subprocess.run([str(Path(sys.executable).with_name("ansible-playbook")), "-i", "localhost,",
                             "-c", "local", str(play)], env=env, capture_output=True, text=True, timeout=40)
    wall_ms = (monotonic_ns() - started) // 1_000_000
    assert snapshot(paths) == before, f"{label}: target was changed"
    output = result.stdout + result.stderr
    if failure:
        reason = "The deployed base Quadlet is missing or differs from its reviewed repository source"
        if failure != "drift" and case[2][1] is not None:
            reason = f"Base Quadlet could not be read as a regular file: {NAMES[-1]}"
        assert result.returncode == 2 and reason in output, output
    else:
        assert result.returncode == 0 and re.search(r"localhost\s+:.*changed=0\s+unreachable=0\s+failed=0", output), output
        timing = re.findall(r"^CODEXIA_ANSIBLE_TASK_TIME duration_ms=(\d+) task=(.+)$", output, re.M)
        assert sorted(name for _, name in timing) == sorted(names), output
        print(f"QUADLET_ADMISSION revision={play.parent.name} sample={label} strategy={strategy}"
              f" tasks_ms={sum(int(ms) for ms, _ in timing)} playbook_ms={wall_ms}", flush=True)


def main():
    base_sha = os.environ.get("CODEXIA_LIFECYCLE_PR_BASE_SHA")
    with tempfile.TemporaryDirectory() as tmp:
        scratch = Path(tmp)
        quadlets = scratch / "quadlets"
        quadlets.mkdir()
        paths = [quadlets / name for name in NAMES]
        for path in paths:
            path.write_bytes((ROOT / "deploy/quadlet" / path.name).read_bytes())
        extra = quadlets / "unrelated.container"
        extra.write_text("unrelated\n")
        paths.append(extra)
        head = playbook(scratch / "head", None, quadlets)
        cases = [head]
        if base_sha:
            assert re.fullmatch(r"[0-9a-f]{40}", base_sha), "expected the immutable PR base commit"
            base = playbook(scratch / "base", base_sha, quadlets)
            if base[2] != head[2]:
                cases.insert(0, base)
                print(f"QUADLET_ADMISSION base={base_sha} head="
                      + subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip())
        for case in cases:
            run(case, paths, "warmup")
        if len(cases) == 2:
            for i, case in enumerate([*cases, *reversed(cases)], 1):
                run(case, paths, f"pair-{i}")
        # Production uses Mitogen; compare both revisions with the same
        # strategy and alternating order rather than only smoke-testing head.
        for case in cases:
            run(case, paths, "mitogen-warmup", strategy="mitogen_linear")
        if len(cases) == 2:
            for i, case in enumerate([*cases, *reversed(cases)], 1):
                run(case, paths, f"mitogen-pair-{i}", strategy="mitogen_linear")
        else:
            run(head, paths, "transport-smoke", strategy="mitogen_linear")

        # Traversal of a known filename is sufficient, even if readdir is denied.
        quadlets.chmod(0o100)
        try:
            assert not os.access(quadlets, os.R_OK), "run the fixture as a non-root user"
            for case in cases:
                run(case, paths, "search-only")
        finally:
            quadlets.chmod(0o700)

        target = quadlets / NAMES[-1]
        source = ROOT / "deploy/quadlet" / target.name
        for mutation in ("missing", "drift", "symlink", "fifo", "directory"):
            target.unlink()
            if mutation == "drift":
                target.write_bytes(source.read_bytes() + b"\n")
            elif mutation == "symlink":
                target.symlink_to(source)
            elif mutation == "fifo":
                os.mkfifo(target)
            elif mutation == "directory":
                target.mkdir()
            for case in cases:
                run(case, paths, mutation, failure=mutation)
            if target.is_dir():
                target.rmdir()
            else:
                target.unlink(missing_ok=True)
            target.write_bytes(source.read_bytes())
            print(f"QUADLET_ADMISSION refusal={mutation} verified", flush=True)


if __name__ == "__main__":
    main()
