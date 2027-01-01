#!/usr/bin/env bash
# Switch the opted-in rootless executor to the exact committed Backend release.
# Called only by scripts/deployment/host/backup-release.mjs after host identity checks.
set -Eeuo pipefail
umask 077

: "${BACKUP_IMAGE:?}"
: "${BACKUP_RECORD_SHA:?}"
: "${BACKUP_RESUME_ENABLED:?}"
: "${BACKUP_PROVISION:=false}"
: "${BACKUP_DORMANT:=false}"
: "${BACKUP_PROFILE:=false}"
: "${BACKUP_EXTRACTOR:?}"
[[ "$BACKUP_RESUME_ENABLED" == true || "$BACKUP_RESUME_ENABLED" == false ]]
[[ "$BACKUP_PROVISION" == true || "$BACKUP_PROVISION" == false ]]
[[ "$BACKUP_DORMANT" == false || ( "$BACKUP_DORMANT" == true && "$BACKUP_PROVISION" == true ) ]]

state="$HOME/.local/state/codexia-deploy"
record="$state/deployed-release.json"
root="$HOME/.local/share/codexia-backup"
release="$root/releases/${BACKUP_IMAGE##*:}"
[[ -f "$state/host.lock" && ! -L "$state/host.lock" ]]
exec 9<"$state/host.lock"
# The running executor's idle recovery check holds the lock for a moment; a real holder still stops this switch.
flock -x -w 5 9
[[ ! -e /var/lib/codexia-bootstrap/uninstall.started ]]
[[ -f "$record" && -O "$record" && ! -L "$record" && "$(stat -c %a "$record")" == 600 ]]
[[ "$(sha256sum < "$record")" == "$BACKUP_RECORD_SHA  -" ]]
for pending in deploy-transaction.json cutover-transaction.json backup-transaction; do
  [[ ! -e "$state/$pending" && ! -L "$state/$pending" ]]
done
image_id="$(podman image inspect --format '{{.Id}}' "$BACKUP_IMAGE")"
running="$(podman inspect --type container --format '{{.State.Running}} {{.State.Health.Status}} {{.Image}}' codexia-api)"
running_id="${running##* }"
[[ "$running" == "true healthy $running_id" && "${image_id#sha256:}" =~ ^[a-f0-9]{64}$ &&
   "${running_id#sha256:}" == "${image_id#sha256:}" ]]

unit=codexia-backup-executor.service
unit_state="$(systemctl --user show "$unit" --property=UnitFileState --value)"
case "$unit_state" in
  enabled|disabled|'') ;;
  masked) echo BACKUP_EXECUTOR_FENCED; exit 0 ;;
  *) echo 'Unrecognized backup executor enablement' >&2; exit 1 ;;
esac
resume_worker=false
if [[ "$BACKUP_RESUME_ENABLED" == true ]]; then
  case "$unit_state" in
    enabled) resume_worker=true ;;
    disabled) exit 0 ;;
    *) echo 'Unrecognized backup executor enablement' >&2; exit 1 ;;
  esac
fi
if [[ "$BACKUP_PROVISION" == true && ! -e "$root/current" ]]; then
  case "$(systemctl --user show "$unit" --property=ActiveState --value)" in
    inactive|failed|'') ;;
    *) echo 'A backup executor without a selected release is not dormant' >&2; exit 1 ;;
  esac
fi
timed() {
  local phase=$1
  shift
  if [[ "$BACKUP_PROFILE" == true ]]; then
    local LC_NUMERIC=C TIMEFORMAT="$phase %3R" status=0
    { time "$@" 2>&7; } 7>&2 2>>"$state/backup-release.timings" || status=$?
    return "$status"
  else
    "$@"
  fi
}
backup_psql() {
  local password
  password="$(podman secret inspect --showsecret --format '{{.SecretData}}' codexia-postgres-admin-password)" || return 1
  [[ "$password" =~ ^[a-fA-F0-9]{64}$ ]] || return 1
  PGPASSWORD="$password" psql -X -qAtw -v ON_ERROR_STOP=1 \
    -h "$HOME/.local/share/codexia-backup-postgres/socket" -U codexia_admin -d codexia "$@"
}
backup_query() { backup_psql -c "$1"; }
# Re-admit a first installation under this release transition's own lock.
# An explicitly stopped or restored runtime must never be treated as a dormant installation.
if [[ "$BACKUP_DORMANT" == true ]]; then
  [[ "$unit_state" == disabled || -z "$unit_state" ]] || { echo BACKUP_EXECUTOR_FENCED; exit 0; }
  jq -e '.recoveryOperationId == null' "$record" >/dev/null || { echo BACKUP_EXECUTOR_FENCED; exit 0; }
  observed="$(backup_psql -f "${BACKUP_DORMANT_SQL:?}")"
  case "$observed" in
    t) ;;
    f) echo BACKUP_EXECUTOR_FENCED; exit 0 ;;
    absent)
      status=0
      podman secret exists codexia-backup-api-database-url || status=$?
      [[ "$status" == 1 && ! -e "$HOME/.config/codexia-backup/database.env" && ! -L "$HOME/.config/codexia-backup/database.env" ]]
      ;;
    *) exit 1 ;;
  esac
fi
ensure_restore_reconciled() {
  [[ "$(backup_query "SELECT NOT EXISTS (SELECT 1 FROM codexia_backup.runs
          WHERE state = 'UNKNOWN' AND reason_code = 'restored_outcome_unknown')")" == t ]] ||
    { echo 'Backup executor requires operator reconciliation before resuming' >&2; return 1; }
}
start_worker() {
  ensure_restore_reconciled &&
    timed recover_worker "$HOME/.local/bin/codexia-backup-control" recover &&
    timed start_worker systemctl --user start "$unit" && systemctl --user is-active --quiet "$unit"
}
extract_release() {
  bash "$BACKUP_EXTRACTOR" "$BACKUP_IMAGE" "$1"
}
verify_release() {
  (cd "$1" && ./bin/node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { isDeepStrictEqual } from "node:util";
    const json = file => JSON.parse(readFileSync(file, "utf8"));
    if (!isDeepStrictEqual(json("app/update-identity.json"), json(process.argv[1]).identity)) process.exit(1);
    await import("./app/node_modules/@codexia/api/dist/backup-console-control.js");
    await import("./app/node_modules/@codexia/api/dist/backup-console-executor.js");
  ' "$record")
}

if [[ -L "$root/current" && "$(realpath -e -- "$root/current")" == "$release" ]]; then
  timed validate_release verify_release "$release"
  if [[ "$resume_worker" == true ]]; then
    case "$(systemctl --user show "$unit" --property=ActiveState --value)" in
      active) ;;
      inactive|failed) start_worker; echo BACKUP_EXECUTOR_RESUMED ;;
      *) echo 'Backup executor is transitioning; retry after it settles' >&2; exit 1 ;;
    esac
  fi
  exit 0
fi
[[ ! -e "$root/current" || -L "$root/current" ]]
# First provisioning has no backup directory yet; an existing path still has to pass the checks below.
[[ -e "$root" || -L "$root" ]] || install -d -m 0700 -- "$root"
[[ -d "$root" && ! -L "$root" && -O "$root" && ! -L "$root/releases" ]]
install -d -m 0700 -- "$root/releases"
[[ -d "$root/releases" && ! -L "$root/releases" && -O "$root/releases" ]]
stage="$(mktemp -d "$root/.install.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
if [[ ! -e "$release" && ! -L "$release" ]]; then
  mkdir "$stage/package"
  timed extract_release extract_release "$stage/package"
  timed validate_release verify_release "$stage/package"
  mv -T -- "$stage/package" "$release"
else
  [[ -d "$release" && ! -L "$release" ]]
  timed validate_release verify_release "$release"
fi
worker="$(systemctl --user show "$unit" --property=ActiveState --value)"
[[ "$worker" == active || "$worker" == inactive || "$worker" == failed ]]
ln -s -- "$release" "$stage/current"
if [[ "$worker" == active || "$resume_worker" == true ]]; then
  ensure_restore_reconciled
  [[ -L "$root/current" ]]
  ln -s -- "$(readlink -e -- "$root/current")" "$stage/previous"
  rollback() {
    timed stop_worker systemctl --user stop "$unit" &&
      mv -Tf -- "$stage/previous" "$root/current" && start_worker
  }
  trap 'result=$?; if (( result != 0 )); then rollback || echo "Prior backup executor needs operator recovery" >&2; fi; rm -rf -- "$stage"; exit "$result"' EXIT
  if [[ "$worker" == active ]]; then timed stop_worker systemctl --user stop "$unit"; fi
  idle="$(backup_query "SELECT NOT EXISTS (SELECT 1 FROM codexia_backup.operations WHERE state IN ('QUEUED', 'RUNNING'))
           AND NOT EXISTS (SELECT 1 FROM codexia_backup.runs WHERE state IN ('QUEUED', 'RUNNING')
                            OR (state = 'UNKNOWN' AND reason_code = 'restored_outcome_unknown'))")"
  [[ "$idle" == t ]]
fi
mv -Tf -- "$stage/current" "$root/current"
if [[ "$worker" == active || "$resume_worker" == true ]]; then start_worker; fi
echo BACKUP_RELEASE_SELECTED
