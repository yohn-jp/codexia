#!/usr/bin/env bash
# Disposable cloud validation only. Do not invoke production provisioning.
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
blocked=0
report_blocked() {
  printf 'CODEXIA_VALIDATION_BLOCKED %s\n' "$1" >&2
  blocked=1
}
state="${CODEXIA_CLOUD_STATE_DIR:?}"
if command -v docker >/dev/null && docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  if bash scripts/dev/cloud-db.sh &&
     docker compose --project-name codexia-cloud-test --project-directory "$state" \
       --env-file "$state/runtime.env" -f scripts/dev/compose.yaml exec -T postgres \
       sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -Xw -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT current_setting('\''server_version_num'\'')::int / 10000 = 17"' | grep -qx t; then
    printf 'CODEXIA_VALIDATION_DATABASE_READY PostgreSQL=17\n'
  else
    report_blocked 'database: existing disposable PG17 service or SQL probe failed'
  fi
else
  report_blocked 'database: Docker/Compose execution unavailable'
fi

# The lifecycle fixture needs an actual Ubuntu 26.04 systemd host, not merely
# packages with matching names. Do not modify the OS of an incompatible host.
(
  . /etc/os-release
  [[ "$ID" == ubuntu && "$VERSION_ID" == 26.04 ]]
) && [[ "$(ps -p 1 -o comm=)" == systemd && -f /sys/fs/cgroup/cgroup.controllers ]] || {
  report_blocked 'deployment: Ubuntu 26.04, systemd PID 1 and cgroup v2 required in an isolated host'
  exit 78
}
if ! command -v podman >/dev/null ||
   ! dpkg --compare-versions "$(podman --version | awk '{print $3}')" ge 5.7 ||
   [[ ! -x /usr/lib/systemd/user-generators/podman-user-generator || ! -c /dev/fuse ]]; then
  report_blocked 'deployment: Podman >=5.7, Quadlet or FUSE unavailable'
fi
if ! command -v ansible-playbook >/dev/null || ! command -v sshfs >/dev/null; then
  report_blocked 'deployment: Ansible or SSHFS unavailable'
fi
if (( blocked )); then exit 78; fi
printf 'CODEXIA_VALIDATION_HOST_PREREQUISITES_READY (rootless lifecycle execution not yet verified)\n'
