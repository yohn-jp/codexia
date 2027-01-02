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

# The path and timer are the boundary that lets accepted requests run; the service behind them is a bounded oneshot.
triggers=(codexia-backup-dispatch.path codexia-backup-dispatch.timer)
path_unit=${triggers[0]}
timer_unit=${triggers[1]}
dispatch=codexia-backup-dispatch.service
# The resident executor of an earlier release. While it is installed its enablement is the operator's choice.
legacy=codexia-backup-executor.service
unit_property() { systemctl --user show "$1" --property="$2" --value; }
legacy_state="$(unit_property "$legacy" UnitFileState)"
unit_state="$legacy_state"
if [[ -z "$unit_state" ]]; then
  unit_state="$(unit_property "$path_unit" UnitFileState)"
  [[ "$unit_state" == "$(unit_property "$timer_unit" UnitFileState)" ]] || {
    echo 'Backup trigger enablement differs; reconcile the operator fence before proceeding' >&2; exit 1;
  }
fi
for unit in "$legacy" "${triggers[@]}" "$dispatch"; do
  [[ "$(unit_property "$unit" UnitFileState)" != masked ]] || { echo BACKUP_EXECUTOR_FENCED; exit 0; }
done
case "$unit_state" in
  enabled|disabled|'') ;;
  *) echo 'Unrecognized backup dispatch enablement' >&2; exit 1 ;;
esac
resume_worker=false
if [[ "$BACKUP_RESUME_ENABLED" == true ]]; then
  case "$unit_state" in
    enabled) resume_worker=true ;;
    disabled) exit 0 ;;
    *) echo 'Unrecognized backup dispatch enablement' >&2; exit 1 ;;
  esac
fi
# active, inactive or failed: whether accepted requests are currently being picked up.
worker_state() {
  local unit value running=inactive
  for unit in "$legacy" "${triggers[@]}" "$dispatch"; do
    value="$(unit_property "$unit" ActiveState)"
    case "$value" in
      active|activating|deactivating|reloading) running=active ;;
      inactive|failed|'') ;;
      *) return 1 ;;
    esac
  done
  printf '%s\n' "$running"
}
if [[ "$BACKUP_PROVISION" == true && ! -e "$root/current" ]]; then
  case "$(worker_state)" in
    inactive|failed|'') ;;
    *) echo 'A backup dispatch without a selected release is not dormant' >&2; exit 1 ;;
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
# The dispatch needs the host lock this script holds, so it is only queued here; it retries until the lock is free.
enable_dispatch() {
  systemctl --user enable --now "${triggers[@]}" && systemctl --user start --no-block "$dispatch" &&
    systemctl --user is-active --quiet "$path_unit" && systemctl --user is-active --quiet "$timer_unit"
}
start_worker() {
  ensure_restore_reconciled &&
    timed recover_worker "$HOME/.local/bin/codexia-backup-control" recover &&
    timed start_worker enable_dispatch
}
# Stop new triggers first. The service is stopped only after the journal is proven idle.
stop_worker() {
  systemctl --user stop "${triggers[@]}" &&
    { [[ -z "$legacy_state" ]] || systemctl --user stop "$legacy"; } &&
    systemctl --user stop "$dispatch" &&
    [[ "$(worker_state)" == inactive ]]
}
# Only an actual resident runtime can be restarted by the resident unit; the unit's presence alone is not authority.
resume_previous() {
  local mode
  mode="$(cd "$root/current" && ./bin/node --input-type=module -e '
    const executor = await import("./app/node_modules/@codexia/api/dist/backup-console-executor.js");
    console.log(executor.backupDispatchMode === "oneshot" ? "oneshot" : "resident");
  ')" || return 1
  if [[ "$mode" == resident && -n "$legacy_state" ]]; then
    systemctl --user disable --now "${triggers[@]}" &&
      systemctl --user stop "$dispatch" &&
      ensure_restore_reconciled &&
      timed recover_worker "$HOME/.local/bin/codexia-backup-control" recover &&
      systemctl --user start "$legacy"
  elif [[ "$mode" == oneshot ]]; then
    start_worker
  else
    return 1
  fi
}
# The operator's choice moves to the triggers before the resident unit that recorded it is removed.
retire_legacy() {
  [[ -n "$legacy_state" ]] || return 0
  { [[ "$legacy_state" != enabled ]] || systemctl --user enable "${triggers[@]}"; } &&
    systemctl --user disable --now "$legacy" &&
    rm -f -- "$HOME/.config/systemd/user/$legacy" &&
    systemctl --user daemon-reload &&
    legacy_state=
}
require_idle_journal() {
  local blocked="'QUEUED', 'RUNNING'"
  # An unchanged selection may drain requests that arrived while its triggers were stopping. No in-flight or
  # unresolved restored claim may be retried by this path.
  [[ "${1:-}" != queued-ok ]] || blocked="'RUNNING'"
  [[ "$(backup_query "SELECT NOT EXISTS (SELECT 1 FROM codexia_backup.operations WHERE state IN ($blocked))
           AND NOT EXISTS (SELECT 1 FROM codexia_backup.runs WHERE state IN ($blocked)
                            OR (state = 'UNKNOWN' AND reason_code = 'restored_outcome_unknown'))")" == t ]]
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
    const executor = await import("./app/node_modules/@codexia/api/dist/backup-console-executor.js");
    if (executor.backupDispatchMode !== "oneshot") process.exit(2);
  ' "$record")
}

if [[ -L "$root/current" && "$(realpath -e -- "$root/current")" == "$release" ]]; then
  status=0
  timed validate_release verify_release "$release" || status=$?
  # The currently selected admitted older release remains on its resident service until an actual new image is selected.
  if [[ "$status" == 2 && -n "$legacy_state" ]]; then echo BACKUP_EXECUTOR_FENCED; exit 0; fi
  [[ "$status" == 0 ]]
  if [[ "$resume_worker" == true ]]; then
    if [[ -n "$legacy_state" ]]; then
      ensure_restore_reconciled
      require_idle_journal
      trap 'result=$?; if (( result != 0 )); then stop_worker || echo "Backup dispatch needs operator recovery" >&2; fi; exit "$result"' EXIT
      stop_worker
      if ! require_idle_journal; then
        # The selected runtime did not change. Let it handle queued requests instead of stranding them with all
        # triggers stopped. If an in-flight or unresolved restore claim remains, preserve the stopped fence.
        require_idle_journal queued-ok
        resume_previous
        trap - EXIT
        retire_legacy
        exit 1
      fi
      start_worker
      trap - EXIT
      retire_legacy
      echo BACKUP_EXECUTOR_RESUMED
    else
      if [[ "$(unit_property "$path_unit" ActiveState)" != active || "$(unit_property "$timer_unit" ActiveState)" != active ]]; then
        start_worker
        echo BACKUP_EXECUTOR_RESUMED
      fi
    fi
  elif [[ "$BACKUP_PROVISION" == true ]]; then
    retire_legacy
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
worker="$(worker_state)"
[[ "$worker" == active || "$worker" == inactive || "$worker" == failed ]]
ln -s -- "$release" "$stage/current"
if [[ "$worker" == active || "$resume_worker" == true ]]; then
  ensure_restore_reconciled
  require_idle_journal
  [[ -L "$root/current" ]]
  ln -s -- "$(readlink -e -- "$root/current")" "$stage/previous"
  rollback() {
    timed stop_worker stop_worker || return 1
    if [[ "$(readlink -e -- "$root/current")" == "$(readlink -e -- "$stage/previous")" ]]; then
      # A newly accepted request is still owned by the unchanged selected release.
      require_idle_journal queued-ok && resume_previous
    else
      require_idle_journal && mv -Tf -- "$stage/previous" "$root/current" && resume_previous
    fi
  }
  trap 'result=$?; if (( result != 0 )); then rollback || echo "Prior backup dispatch needs operator recovery" >&2; fi; rm -rf -- "$stage"; exit "$result"' EXIT
  timed stop_worker stop_worker
  # A request accepted while the triggers were stopping keeps the current release.
  require_idle_journal
fi
mv -Tf -- "$stage/current" "$root/current"
if [[ "$worker" == active || "$resume_worker" == true ]]; then
  # The resident executor is removed only once the triggers have taken over, so a failure can still return to it.
  start_worker
  trap 'rm -rf -- "$stage"' EXIT
  retire_legacy
elif [[ "$BACKUP_PROVISION" == true ]]; then
  retire_legacy
fi
echo BACKUP_RELEASE_SELECTED
