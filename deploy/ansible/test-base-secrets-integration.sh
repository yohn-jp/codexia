#!/usr/bin/env bash
# Only run on a disposable CI VM. All credentials below are synthetic fixtures.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "$(lsb_release -rs)" = 26.04
tmp=$(mktemp -d /tmp/codexia-base-secrets.XXXXXX)
cleanup() {
  local status=$?
  trap - EXIT
  if [[ "$tmp" == /tmp/codexia-base-secrets.* && -d "$tmp" && ! -L "$tmp" ]]; then
    sudo rm -rf -- "$tmp" || printf 'Phase B secrets fixture cleanup could not remove its temporary directory.\n' >&2
  fi
  printf 'Phase B secrets fixture cleanup preserved script status %s.\n' "$status" >&2
  exit "$status"
}
trap cleanup EXIT
umask 077
service_user=${CODEXIA_SERVICE_USER:?missing rootless fixture identity}
service_uid=$(id -u "$service_user")
service_home=$(getent passwd "$service_user" | cut -d: -f6)
test "$(id -un)" != "$service_user"
sudo -n true
as_service() {
  sudo -u "$service_user" env HOME="$service_home" XDG_CONFIG_HOME="$service_home/.config" XDG_DATA_HOME="$service_home/.local/share" XDG_STATE_HOME="$service_home/.local/state" XDG_RUNTIME_DIR="/run/user/$service_uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$service_uid/bus" bash -c 'cd "$HOME" && exec "$@"' bash "$@"
}
podman() { as_service /usr/bin/podman "$@"; }
systemctl() {
  if [[ "${1:-}" == --user ]]; then as_service /usr/bin/systemctl "$@"; else command systemctl "$@"; fi
}
export XDG_RUNTIME_DIR="/run/user/$service_uid"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
for _ in $(seq 1 20); do
  if systemctl --user show --property=Version >/dev/null 2>&1; then break; fi
  sleep 1
done
systemctl --user show --property=Version
test "$(podman info --format '{{.Host.Security.Rootless}}')" = true
for name in codexia-postgres codexia-data; do
  rc=0; podman volume exists "$name" || rc=$?
  test "$rc" = 1
done
# Exercise the production VM helper against real Podman before the standalone
# file-adoption fixture creates its synthetic baseline.
managed_names=(codexia-postgres-admin-password codexia-postgres-app-password
               codexia-auth-database-url codexia-auth-secret codexia-oauth-introspection-client-secret)
for name in "${managed_names[@]}" codexia-tunnel-token; do
  rc=0; podman secret exists "$name" || rc=$?
  test "$rc" = 1
done
state_dir="$service_home/.local/state/codexia-deploy"
repo_root=$(git rev-parse --show-toplevel)
host_id=$(tr -d '\n' </etc/machine-id | sha256sum | cut -d' ' -f1)
receipt="$state_dir/bootstrap-secret-ids.json"
managed_apply() {
  jq -cn --arg host "$host_id" --argjson hashes "$1" --argjson installing "$2" \
    '{target:{repository:"yohn-jp/codexia",repositoryId:1450072993,ownerId:405},hostId:$host,secretHashes:$hashes,installing:$installing}' |
    as_service env CODEXIA_DISPOSABLE_HOST=base-integration node "$repo_root/scripts/deployment/host/main.mjs" managed-secrets
}
managed_apply '{}' true | jq -e '.changed == true' >/dev/null
admission=$(as_service cat "$receipt")
managed_apply "$admission" false | jq -e '.changed == false' >/dev/null
as_service env CODEXIA_DISPOSABLE_HOST=base-integration node --input-type=module - "$repo_root" <<'NODE'
import assert from 'node:assert/strict';
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
const root = process.argv[2];
const { run } = await import(pathToFileURL(root + '/scripts/deployment/host/common.mjs'));
const { withManagedAuthPassword } = await import(pathToFileURL(root + '/scripts/deployment/host/secrets.mjs'));
await withManagedAuthPassword({ user: userInfo(), env: process.env, execute: run, lockHolderPid: null }, ({input}) => {
  assert.ok(/^[a-f0-9]{64}$/u.test(Buffer.from(input.trim(), 'base64').toString('utf8')));
});
NODE
for name in "${managed_names[@]}"; do podman secret rm "$name" >/dev/null; done
as_service rm "$receipt"
printf '%064d' 1 > "$tmp/admin"
printf '%064d\n' 2 > "$tmp/app"
apply() {
  node --input-type=module - "$tmp/admin" "$tmp/app" <<'NODE' | as_service env CODEXIA_DISPOSABLE_HOST=base-integration node "$repo_root/scripts/deployment/host/main.mjs" base-secrets
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [adminFile, appFile] = process.argv.slice(2);
const read = file => {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    assert.ok(info.isFile() && info.uid === process.getuid() && [0o400, 0o600].includes(info.mode & 0o777));
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
};
const request = {
  target: { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 },
  inputs: { 'codexia-postgres-admin-password': read(adminFile), 'codexia-postgres-app-password': read(appFile) },
  approved: true,
};
process.stdout.write(JSON.stringify(request));
NODE
}
printf 'invalid' > "$tmp/app"
if apply > "$tmp/invalid-database-secret.log"; then echo 'Malformed database credential accepted' >&2; exit 1; fi
for name in codexia-postgres-admin-password codexia-postgres-app-password; do
  rc=0; podman secret exists "$name" || rc=$?
  test "$rc" = 1
done
printf '%064d\n' 2 > "$tmp/app"
apply > "$tmp/first.log" || { cat "$tmp/first.log"; exit 1; }
for pair in 'admin codexia-postgres-admin-password' 'app codexia-postgres-app-password'; do
  read -r file name <<< "$pair"
  podman secret inspect --showsecret "$name" | jq -j '.[0].SecretData' | cmp - "$tmp/$file"
done
apply > "$tmp/repeat.log" || { cat "$tmp/repeat.log"; exit 1; }
jq -e '.changed == false' "$tmp/repeat.log" >/dev/null
podman volume create codexia-postgres >/dev/null
apply > "$tmp/adopt.log" || { cat "$tmp/adopt.log"; exit 1; }
jq -e '.changed == false' "$tmp/adopt.log" >/dev/null
# A missing secret on a pre-existing volume must not be recreated.
podman secret rm codexia-postgres-app-password >/dev/null
if apply > "$tmp/fail.log"; then echo 'Existing volume with missing secret accepted' >&2; exit 1; fi
rc=0; podman secret exists codexia-postgres-app-password || rc=$?
test "$rc" = 1
printf '%064d\n' 2 | podman secret create codexia-postgres-app-password - >/dev/null
podman secret inspect --showsecret codexia-postgres-app-password | jq -j '.[0].SecretData' | cmp - <(printf '%064d\n' 2)
if grep -Eq '0{63}[12]' "$tmp/"*.log; then
  echo 'Credential appeared in Ansible output' >&2; exit 1
fi
printf '%s\n' 'Verified real rootless Podman secret creation, exact adoption, idempotence and existing-data missing-secret denial.'
