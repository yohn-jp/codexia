#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ "${GITHUB_ACTIONS:-}" == true && "${CODEXIA_DISPOSABLE_HOST:-}" == push-host ]] || fail 'Run only in the disposable push-host workflow.'
[[ "$(lsb_release -rs)" == 26.04 && "$(uname -m)" == x86_64 ]] || fail 'Unsupported native host fixture.'
[[ "$(id -u)" != 0 && -n "${RUNNER_TEMP:-}" && -d "$RUNNER_TEMP" ]] || fail 'The fixture requires the non-root Actions runner.'

service_user=codexia
service_uid=22001
service_gid=22001
service_home=/home/codexia
if getent passwd "$service_user" >/dev/null 2>&1 || getent passwd "$service_uid" >/dev/null 2>&1 || \
   getent group "$service_gid" >/dev/null 2>&1 || [[ -e "$service_home" || -L "$service_home" ]]; then
  fail 'Push-host fixture identity already exists; refusing adoption.'
fi

evidence_dir="$RUNNER_TEMP/codexia-push-host"
mkdir -m 0700 "$evidence_dir"
source_dir="$evidence_dir/source"
mkdir -p "$source_dir"
node --input-type=module - "$source_dir" <<'NODE'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HOST_PROGRAM_FILES } from './scripts/deployment/engine/host-program.mjs';
const repository = process.cwd();
const destination = process.argv[2];
for (const file of HOST_PROGRAM_FILES) {
  const target = path.join(destination, file);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(path.join(repository, file), target);
}
writeFileSync(path.join(destination, 'deploy/product-contract.json'), JSON.stringify({ serviceUid: 22001, serviceGid: 22001 }), { mode: 0o644 });
NODE

group_owned=false
identity_owned=false
phase=account-setup
cleanup() {
  local status=$? cleanup_status=0
  trap - EXIT
  set +e
  if [[ "$identity_owned" == true ]]; then
    observed=$(getent passwd "$service_user" 2>/dev/null)
    if [[ "$(id -u "$service_user" 2>/dev/null)" == "$service_uid" && "$(id -g "$service_user" 2>/dev/null)" == "$service_gid" && \
          "$(printf '%s' "$observed" | cut -d: -f6)" == "$service_home" && ! -L "$service_home" ]]; then
      sudo loginctl disable-linger "$service_user" >/dev/null 2>&1 || cleanup_status=1
      sudo systemctl stop "user@$service_uid.service" >/dev/null 2>&1 || true
      sudo userdel --remove "$service_user" >/dev/null 2>&1 || cleanup_status=1
    else
      printf 'Refusing to remove a changed fixture identity: %s\n' "$service_user" >&2
      cleanup_status=1
    fi
  fi
  if [[ "$group_owned" == true ]] && getent group "$service_gid" >/dev/null 2>&1; then
    observed_group=$(getent group "$service_user" 2>/dev/null)
    if [[ "$(printf '%s' "$observed_group" | cut -d: -f3)" == "$service_gid" && -z "$(printf '%s' "$observed_group" | cut -d: -f4)" ]]; then
      sudo groupdel "$service_user" >/dev/null 2>&1 || cleanup_status=1
    else
      printf 'Refusing to remove a changed fixture group: %s\n' "$service_user" >&2
      cleanup_status=1
    fi
  fi
  if getent passwd "$service_user" >/dev/null 2>&1 || getent passwd "$service_uid" >/dev/null 2>&1 || \
     getent group "$service_gid" >/dev/null 2>&1 || [[ -e "$service_home" || -L "$service_home" ]]; then cleanup_status=1; fi
  if (( status == 0 && cleanup_status != 0 )); then status=$cleanup_status; fi
  node --input-type=module - "$evidence_dir/host-fixture-outcome.json" "$status" "$cleanup_status" "$phase" <<'NODE'
import { writeFile } from 'node:fs/promises';
const [file, exitStatus, cleanupStatus, lastPhase] = process.argv.slice(2);
const result = {
  format: 'codexia-push-host-result/v2', sourceSha: process.env.GITHUB_SHA,
  workflowRunId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  runnerName: process.env.RUNNER_NAME, outcome: Number(exitStatus) === 0 ? 'PASS' : 'FAIL',
  exitStatus: Number(exitStatus), lastPhase,
  cleanupStatus: Number(cleanupStatus) === 0 ? 'PASS' : 'FAIL',
  fixture: { proofMode: 'GitHub Actions disposable Ubuntu 26.04 host runner', serviceUser: 'codexia', serviceUid: 22001, serviceGid: 22001, serviceHome: '/home/codexia' },
  observations: { convergence: Number(exitStatus) === 0 ? 'PASS: native Node host setup and repeat convergence' : 'NOT_ESTABLISHED', userManager: Number(exitStatus) === 0 ? 'PASS: lingering user manager and rootless Podman' : 'NOT_ESTABLISHED' },
};
if (!/^[a-f0-9]{40}$/u.test(result.sourceSha ?? '') || !/^\d+$/u.test(result.workflowRunId ?? '') || !result.runnerName) throw new Error('Refusing unbound Push host evidence.');
await writeFile(file, JSON.stringify(result, null, 2) + '\n', { mode: 0o644, flag: 'wx' });
NODE
  if (( cleanup_status != 0 )); then status=1; fi
  exit "$status"
}
trap cleanup EXIT

phase=native-host-convergence
mapfile -d '' -t skeleton_entries < <(find /etc/skel -mindepth 1 -maxdepth 1 -printf '%f\0')
[[ "${#skeleton_entries[@]}" -gt 0 ]]
sudo groupadd --gid "$service_gid" "$service_user"
group_owned=true
sudo useradd --uid "$service_uid" --gid "$service_gid" --no-create-home --home-dir "$service_home" --shell /bin/bash --password '!' \
  --key SUB_UID_COUNT=65536 --key SUB_GID_COUNT=65536 "$service_user"
identity_owned=true
sudo install -d -o "$service_user" -g "$service_user" -m 0700 "$service_home"
for entry in "${skeleton_entries[@]}"; do
  [[ ! -e "$service_home/$entry" && ! -L "$service_home/$entry" ]] || fail 'The service home inherited a distribution skeleton entry.'
done
# The disposable account owns its canonical host lock, just as the normal operator entry requires.
lock_dir="$service_home/.local/state/codexia-deploy"
lock_file="$lock_dir/host.lock"
sudo -H -u "$service_user" -- /usr/bin/mkdir -p -m 0700 "$lock_dir"
sudo -H -u "$service_user" -- /usr/bin/install -m 0600 /dev/null "$lock_file"
run_host() {
  local node_bin
  node_bin=$(command -v node)
  [[ -x "$node_bin" && "$node_bin" = /* ]] || fail 'Node.js must resolve to an executable absolute path.'
  # The fixed host program still verifies the actual exclusive lock and service-owned inode itself.
  sudo "$node_bin" --input-type=module - "$source_dir" "$lock_file" <<'NODE'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const [source, file] = process.argv.slice(2);
const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
try {
  const lock = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '9'], {
    stdio: [...Array(9).fill('ignore'), fd],
  });
  assert.equal(lock.status, 0);
  const result = spawnSync(process.execPath, [path.join(source, 'scripts/deployment/host/main.mjs'), 'configure-host'], {
    env: { ...process.env, CODEXIA_OPERATOR_HOST_LOCK_FD: '9' },
    stdio: ['ignore', 'inherit', 'inherit', ...Array(6).fill('ignore'), fd],
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.closeSync(fd);
}
NODE
}
first=$(run_host | tee "$evidence_dir/host-convergence.log")
second=$(run_host)
[[ "$first" == "$second" ]] || fail 'Repeated native host setup did not return the same identity.'
[[ "$(getent passwd "$service_user" | cut -d: -f3-4)" == "$service_uid:$service_gid" ]]
[[ "$(stat -c '%a:%u:%g' "$service_home")" == "700:$service_uid:$service_gid" ]]
[[ "$(loginctl show-user "$service_user" --property=Linger --value)" == yes ]]
[[ "$(sudo systemctl is-active "user@$service_uid.service")" == active ]]
rootless() (
  cd /
  sudo -H -u "$service_user" env HOME="$service_home" XDG_CONFIG_HOME="$service_home/.config" XDG_DATA_HOME="$service_home/.local/share" \
    XDG_STATE_HOME="$service_home/.local/state" XDG_RUNTIME_DIR="/run/user/$service_uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$service_uid/bus" /usr/bin/podman "$@"
)
[[ "$(rootless info --format '{{.Host.Security.Rootless}}')" == true ]]
phase=post-convergence
printf '%s\n' 'PASS: native Node host baseline converged twice and the service user manager is rootless-ready.'
