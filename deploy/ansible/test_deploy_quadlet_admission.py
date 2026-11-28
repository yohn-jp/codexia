"""Exercise the production Quadlet file admission on an isolated controller/target."""

import json
import os
from pathlib import Path
import re
import subprocess
import stat
import sys
import tempfile

import yaml

ROOT = Path(__file__).resolve().parents[2]
TASKS = "deploy/ansible/verify-deploy-base-runtime.yml"
MODULE = "deploy/ansible/library/codexia_quadlet_checksums.py"
NAMES = ("codexia.network", "codexia-data.network", "codexia-postgres.volume",
         "codexia-data.volume", "codexia-history.volume", "codexia-db.container")


def playbook(directory, quadlets):
    tasks = yaml.safe_load((ROOT / TASKS).read_bytes())
    stop = next(i for i, task in enumerate(tasks) if task["name"] == "Read the generated PostgreSQL service origin")
    prefix = tasks[:stop]
    assert prefix and all("name" in task for task in prefix)
    directory.mkdir()
    (directory / "library").mkdir()
    (directory / "library" / Path(MODULE).name).write_bytes((ROOT / MODULE).read_bytes())
    play = directory / "site.yml"
    play.write_text(json.dumps([{"hosts": "localhost", "gather_facts": False, "tasks": prefix,
                                 "vars": {"repo_root": str(ROOT), "quadlet_dir": str(quadlets),
                                          "ansible_python_interpreter": sys.executable}}]))
    return play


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


def run(play, paths, label, failure=None, strategy="linear"):
    env = {**os.environ, "ANSIBLE_STRATEGY": strategy, "ANSIBLE_NOCOLOR": "1"}
    if strategy == "mitogen_linear":
        import ansible_mitogen
        env["ANSIBLE_STRATEGY_PLUGINS"] = str(Path(ansible_mitogen.__file__).parent / "plugins/strategy")
    before = snapshot(paths)
    result = subprocess.run(
        [str(Path(sys.executable).with_name("ansible-playbook")), "-i", "localhost,",
         "-c", "local", str(play)], env=env, capture_output=True, text=True, timeout=40)
    assert snapshot(paths) == before, f"{label}: target was changed"
    output = result.stdout + result.stderr
    if failure:
        reason = ("The deployed base Quadlet is missing or differs from its reviewed repository source"
                  if failure == "drift" else f"Base Quadlet could not be read as a regular file: {NAMES[-1]}")
        assert result.returncode == 2 and reason in output, output
    else:
        assert result.returncode == 0 and re.search(
            r"localhost\\s+:.*changed=0\\s+unreachable=0\\s+failed=0", output), output


def main():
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
        play = playbook(scratch / "head", quadlets)
        run(play, paths, "admission")
        run(play, paths, "mitogen-admission", strategy="mitogen_linear")

        # Traversal of a known filename is sufficient, even if readdir is denied.
        quadlets.chmod(0o100)
        try:
            assert not os.access(quadlets, os.R_OK), "run the fixture as a non-root user"
            run(play, paths, "search-only")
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
            run(play, paths, mutation, failure=mutation)
            if target.is_dir():
                target.rmdir()
            else:
                target.unlink(missing_ok=True)
            target.write_bytes(source.read_bytes())
            print(f"QUADLET_ADMISSION refusal={mutation} verified", flush=True)


if __name__ == "__main__":
    main()
