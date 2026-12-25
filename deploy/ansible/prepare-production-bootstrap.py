#!/usr/bin/env python3
"""Prepare an ephemeral, pinned GitHub Actions Ansible controller for the read-only SSH preflight.

This operation never opens a network connection or writes to the target VM.
"""
from __future__ import annotations

import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

import yaml

USERNAME = re.compile(r"[a-z_][a-z0-9_-]{0,31}\Z")
RUN_NUMBER = re.compile(r"[1-9][0-9]*\Z")
class InvalidBootstrapInput(ValueError):
    pass


def required(env: dict[str, str], name: str) -> str:
    value = env.get(name, "")
    if not value:
        raise InvalidBootstrapInput(f"Missing protected input: {name}")
    return value


def validate_host(host: str) -> None:
    try:
        ipaddress.ip_address(host)
        if "%" in host:
            raise ValueError("Scoped IP addresses are unsupported")
        return
    except ValueError:
        pass
    if len(host) > 253 or not all(re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", p) for p in host.split(".")):
        raise InvalidBootstrapInput("Bootstrap host must be a single literal address or DNS name")


def validate_management_binding(env: dict[str, str], repository: str, repository_id: str,
                                owner_id: str, host: str) -> None:
    if host != required(env, "CODEXIA_MANAGEMENT_HOSTNAME"):
        raise InvalidBootstrapInput("Bootstrap target must equal the reviewed management hostname")
    try:
        target = json.loads(required(env, "CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET"))
        valid = (isinstance(target, dict) and target.get("repository") == repository
                 and str(target.get("repositoryId")) == repository_id
                 and str(target.get("ownerId")) == owner_id
                 and target.get("sshHostname") == host
                 and isinstance(target.get("sshPolicyId"), str) and bool(target["sshPolicyId"]))
    except (ValueError, TypeError) as exc:
        raise InvalidBootstrapInput("Invalid protected Cloudflare management target") from exc
    if not valid:
        raise InvalidBootstrapInput("Bootstrap target differs from the protected repository and Cloudflare SSH ingress")


def prepare(env: dict[str, str]) -> dict[str, str]:
    if (env.get("GITHUB_ACTIONS") != "true" or
            env.get("GITHUB_REF") != "refs/heads/main" or env.get("GITHUB_EVENT_NAME") != "workflow_dispatch"):
        raise InvalidBootstrapInput("Production bootstrap preparation is restricted to manual runs on protected main")
    repository = required(env, "GITHUB_REPOSITORY")
    owner_match = re.fullmatch(r"([A-Za-z0-9-]+)/codexia", repository)
    repository_id = required(env, "GITHUB_REPOSITORY_ID")
    owner_id = required(env, "GITHUB_REPOSITORY_OWNER_ID")
    if not owner_match or not RUN_NUMBER.fullmatch(repository_id) or not RUN_NUMBER.fullmatch(owner_id):
        raise InvalidBootstrapInput("Missing immutable repository identity")
    host = required(env, "CODEXIA_BOOTSTRAP_HOST")
    validate_host(host)
    validate_management_binding(env, repository, repository_id, owner_id, host)
    user = required(env, "CODEXIA_BOOTSTRAP_SSH_USER")
    if not USERNAME.fullmatch(user) or user in ("root", "codexia"):
        raise InvalidBootstrapInput("Bootstrap must use an independent non-root administrator SSH identity")
    runner_temp = Path(required(env, "RUNNER_TEMP")).resolve(strict=True)
    cloudflared = runner_temp / "cloudflared"
    proxy = Path(__file__).resolve().parents[2] / "scripts/deployment/ssh/cloudflared-proxy.sh"
    if (cloudflared.is_symlink() or not cloudflared.is_file() or not os.access(cloudflared, os.X_OK)
            or proxy.is_symlink() or not proxy.is_file() or not os.access(proxy, os.X_OK)):
        raise InvalidBootstrapInput("The pinned Cloudflare SSH transport is unavailable")
    root = runner_temp / "codexia-bootstrap"
    if root.exists() or root.is_symlink():
        raise InvalidBootstrapInput("Refusing to reuse an existing bootstrap controller directory")
    root.mkdir(mode=0o700)
    control = root / "control"
    control.mkdir(mode=0o700)
    profile = json.loads(Path(__file__).resolve().parents[1].joinpath("product-contract.json").read_text(encoding="utf-8"))
    vars_ = {
        "codexia_service_user": "codexia", "codexia_service_group": "codexia",
        "codexia_service_home": "/home/codexia", "codexia_service_uid": profile["serviceUid"],
        "codexia_service_gid": profile["serviceGid"],
    }

    ssh = root / "ssh"
    ssh.mkdir(mode=0o700)
    key = ssh / "id_ed25519"
    key.write_text(required(env, "CODEXIA_BOOTSTRAP_SSH_PRIVATE_KEY").rstrip("\n") + "\n", encoding="utf-8")
    key.chmod(0o600)
    known = ssh / "known_hosts"
    known.write_text(required(env, "CODEXIA_BOOTSTRAP_SSH_KNOWN_HOSTS").rstrip("\n") + "\n", encoding="utf-8")
    known.chmod(0o600)
    try:
        subprocess.run(["ssh-keygen", "-y", "-P", "", "-f", str(key)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["ssh-keygen", "-F", host, "-f", str(known)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.CalledProcessError) as exc:
        raise InvalidBootstrapInput("Bootstrap SSH key or independently pinned target host key is invalid") from exc
    config = ssh / "config"
    config.write_text(f"""Host codexia-bootstrap-target
    HostName {host}
    User {user}
    IdentityFile {key}
    IdentitiesOnly yes
    BatchMode yes
    ConnectTimeout 10
    StrictHostKeyChecking yes
    UserKnownHostsFile {known}
    GlobalKnownHostsFile /dev/null
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    ProxyCommand "{proxy}" %h
""", encoding="utf-8")
    config.chmod(0o600)

    # Scope connection settings to the SSH host. Global extra-vars would also
    # redirect plays' delegate_to: localhost tasks to the VM.
    connection = {
        "ansible_host": "codexia-bootstrap-target",
        "ansible_user": user,
        "ansible_connection": "ssh",
        "ansible_ssh_common_args": f"-F {shlex.quote(str(config))}",
        "ansible_ssh_private_key_file": str(key),
        "ansible_ssh_use_tty": False,
    }
    inventory = {"all": {"children": {"codexia": {
        "hosts": {"codexia-target": connection}, "vars": vars_,
    }}}}
    (control / "inventory.yml").write_text(yaml.safe_dump(inventory, sort_keys=False), encoding="utf-8")

    overrides = {"codexia_stage": "inspect"}
    runtime = control / "runtime-vars.json"
    runtime.write_text(json.dumps(overrides, separators=(",", ":")) + "\n", encoding="utf-8")
    runtime.chmod(0o600)
    outputs = env.get("GITHUB_OUTPUT")
    if outputs:
        with open(outputs, "a", encoding="utf-8") as output:
            output.write(f"host={host}\nuser={user}\ncontrol={control}\nssh_config={config}\n")
    return {"control": str(control), "host": host}


if __name__ == "__main__":
    try:
        result = prepare(dict(os.environ))
        print("Protected preflight inputs validated for the pinned bootstrap target; no secret values were logged.")
    except InvalidBootstrapInput as error:
        print(f"Bootstrap preflight refused: {error}", file=sys.stderr)
        sys.exit(1)
