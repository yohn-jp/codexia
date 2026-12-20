#!/usr/bin/env bash
# Disposable verification only. Never modify a production host or database.
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
: "${CODEXIA_CLOUD_STATE_DIR:?Run scripts/dev/setup.sh first}"
state="$CODEXIA_CLOUD_STATE_DIR"
[[ -d "$state" && ! -L "$state" ]] || {
  echo 'CODEXIA_VALIDATION_BLOCKED: missing or linked disposable state directory' >&2
  exit 78
}
blocked=0
report_blocked() {
  printf 'CODEXIA_VALIDATION_BLOCKED %s\n' "$1" >&2
  blocked=1
}
# Do not let a cloud agent start/modify containers on a remote Docker daemon.
local_docker() {
  command -v docker >/dev/null || return 1
  local endpoint
  if [[ -n "${DOCKER_HOST:-}" ]]; then
    [[ -z "${DOCKER_CONTEXT:-}" ]] || return 1
    endpoint="$DOCKER_HOST"
  else
    endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)" || return 1
  fi
  [[ "$endpoint" == unix:///* ]] || return 1
  docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1
}
if local_docker; then
  if bash scripts/dev/cloud-db.sh &&
    env -u CODEXIA_CLOUD_DB_IMAGE docker compose --project-name codexia-cloud-test --project-directory "$state" \
      --env-file "$state/runtime.env" --env-file "$state/image.env" -f "$root/scripts/dev/compose.yaml" exec -T postgres \
      sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -Xw -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SHOW server_version_num"' \
      | grep -Eq '^18[0-9]{4}$'; then
    echo 'CODEXIA_VALIDATION_DATABASE_READY PostgreSQL=18'
  else
    report_blocked 'database: disposable PostgreSQL 18 could not be started and queried'
  fi
else
  report_blocked 'database: local Docker/Compose unavailable (remote daemons refused)'
fi

# Host qualification is separate from DB readiness. A rootfs version string alone
# never proves systemd, cgroups or user namespace capabilities.
host_ready=false
if [[ -r /etc/os-release ]] &&
  ( . /etc/os-release; [[ "$ID" == ubuntu && "$VERSION_ID" == 26.04 ]] ) &&
  [[ "$(ps -p 1 -o comm=)" == systemd && -r /sys/fs/cgroup/cgroup.controllers ]]; then
  host_ready=true
else
  report_blocked 'deployment: requires isolated Ubuntu 26.04, systemd PID 1 and cgroup v2'
fi

# Only on a qualified isolated host: install missing host packages noninteractively.
# Use the existing lifecycle workflow's package set. No upgrades of installed packages.
if [[ "$host_ready" == true ]]; then
  packages=(podman uidmap netavark aardvark-dns passt slirp4netns
    fuse-overlayfs dbus-user-session age sshfs fuse3 python3-venv jq acl
    ca-certificates lsb-release iproute2 openssh-client curl openssl)
  missing=()
  for package in "${packages[@]}"; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -qx 'install ok installed' ||
      missing+=("$package")
  done
  if (( ${#missing[@]} > 0 )); then
    if command -v sudo >/dev/null && sudo -n true; then
      log="$state/host-packages.log"
      if ! (sudo -n apt-get update -qq && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}") >"$log" 2>&1; then
        report_blocked "deployment: package installation failed (see $log)"
      fi
    else
      report_blocked 'deployment: required packages missing and passwordless sudo unavailable'
    fi
  fi
  # Establish the local user-bus address for later independent agent shells.
  runtime="/run/user/$(id -u)"
  if [[ -d "$runtime" && -S "$runtime/bus" ]]; then
    export XDG_RUNTIME_DIR="$runtime"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus"
  fi
  if command -v podman >/dev/null &&
    dpkg --compare-versions "$(podman --version | awk '{print $3}')" ge 5.7 &&
    [[ -x /usr/lib/systemd/user-generators/podman-user-generator && -c /dev/fuse ]] &&
    systemctl --user is-active default.target >/dev/null 2>&1 &&
    podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null | grep -qx true; then
    envfile="$HOME/.local/share/codexia-dev/env.sh"
    if [[ -f "$envfile" && ! -L "$envfile" ]]; then
      printf 'export XDG_RUNTIME_DIR=%q\nexport DBUS_SESSION_BUS_ADDRESS=%q\n' "$XDG_RUNTIME_DIR" "$DBUS_SESSION_BUS_ADDRESS" >> "$envfile"
    fi
    echo 'CODEXIA_VALIDATION_ROOTLESS_READY Podman+Quadlet+systemd'
  else
    report_blocked 'deployment: rootless Podman >=5.7, Quadlet, FUSE or user manager unavailable'
  fi
  venv="$HOME/.local/share/codexia-dev/ansible"
  if command -v python3 >/dev/null &&
    bash scripts/shared/python-env.sh ensure python3 "$venv" -r deploy/ansible/requirements.txt >"$state/ansible-setup.log" 2>&1 &&
    "$venv/bin/ansible-playbook" --version >/dev/null 2>&1 &&
    command -v sshfs >/dev/null; then
    # Setup has already published its toolchain env. Add the tested Ansible path
    # for subsequent independent shells, without modifying the host-wide PATH.
    envfile="$HOME/.local/share/codexia-dev/env.sh"
    if [[ -f "$envfile" && ! -L "$envfile" ]]; then
      printf 'case ":$PATH:" in *:%q:*) ;; *) export PATH=%q:"$PATH" ;; esac\n' "$venv/bin" "$venv/bin" >> "$envfile"
    fi
    echo 'CODEXIA_VALIDATION_ANSIBLE_READY'
  else
    report_blocked "deployment: Ansible or SSHFS unavailable (see $state/ansible-setup.log)"
  fi
fi
if (( blocked )); then exit 78; fi
echo 'CODEXIA_VALIDATION_HOST_PREREQUISITES_READY (lifecycle acceptance must run separately)'
