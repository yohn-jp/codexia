#!/usr/bin/env python3
"""Emit the pinned Ansible transport environment from one installed authority.

Usage: <venv>/bin/python scripts/ci/ansible/strategy_env.py [--profile]
No shell code or per-workflow version strings are required. Fail closed.
"""
from importlib.metadata import version
from pathlib import Path
import os
import sys

# The requirements file is the sole authority for tool versions.
REQUIREMENTS = Path(__file__).resolve().parents[3] / "deploy/ansible/requirements.txt"
EXPECTED = {}
for line in REQUIREMENTS.read_text(encoding="utf-8").splitlines():
    if line and not line.startswith("#"):
        name, pin = line.split("==", 1)
        if not name or not pin or name in EXPECTED:
            raise RuntimeError("Invalid pinned Ansible requirement")
        EXPECTED[name] = pin
if set(EXPECTED) != {"ansible-core", "mitogen"}:
    raise RuntimeError("Ansible requirements must pin exactly core and Mitogen")
STRATEGY = "mitogen_linear"


def build_environment():
    for dependency, expected in EXPECTED.items():
        actual = version(dependency)
        if actual != expected:
            raise RuntimeError(f"Unreviewed Ansible dependency: {dependency}")
    import ansible_mitogen

    plugins = Path(ansible_mitogen.__file__).resolve().parent / "plugins" / "strategy"
    if not (plugins / f"{STRATEGY}.py").is_file():
        raise RuntimeError("Pinned Mitogen strategy is unavailable")
    return {
        "ANSIBLE_STRATEGY": STRATEGY,
        "ANSIBLE_STRATEGY_PLUGINS": str(plugins),
        "ANSIBLE_SSH_PIPELINING": "True",
    }


def main():
    if sys.argv[1:] not in ([], ["--profile"]):
        raise RuntimeError("Unexpected Ansible strategy environment arguments")
    target = os.environ.get("GITHUB_ENV")
    if not target or not Path(target).is_file():
        raise RuntimeError("GitHub environment file is unavailable")
    lines = build_environment()
    if sys.argv[1:] == ["--profile"]:
        callback = Path("deploy/ansible/callback_plugins").resolve()
        if not (callback / "codexia_profile.py").is_file():
            raise RuntimeError("Profile callback is unavailable")
        lines.update({
            "ANSIBLE_CALLBACK_PLUGINS": str(callback),
            "ANSIBLE_CALLBACKS_ENABLED": "codexia_profile",
        })
    with open(target, "a", encoding="utf-8") as handle:
        for key, value in lines.items():
            if "\n" in value or "\r" in value:
                raise RuntimeError("Invalid environment path")
            handle.write(f"{key}={value}\n")


if __name__ == "__main__":
    main()
