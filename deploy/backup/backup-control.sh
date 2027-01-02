#!/usr/bin/env bash
set -Eeuo pipefail

settings="$HOME/.config/codexia-backup/executor.env"
if [[ ! -f "$settings" || -L "$settings" || ! -O "$settings" || "$(stat -c %a -- "$settings")" != 600 ]]; then
  echo 'Backup executor requires an owner-only environment file' >&2
  exit 1
fi
release="$HOME/.local/share/codexia-backup/current"
node="$release/bin/node"
command=backup-console-control.js
if [[ $# == 0 ]]; then command=backup-console-executor.js; fi
entrypoint="$(realpath -e -- "$release/app/node_modules/@codexia/api/dist/$command")" &&
  [[ -x "$node" && -f "$entrypoint" ]] || { echo 'Certified backup runtime is unavailable' >&2; exit 1; }
database="${settings%/*}/database.env"
env_files=()
if [[ -e "$database" || -L "$database" ]]; then
  [[ -f "$database" && ! -L "$database" && -O "$database" && "$(stat -c %a -- "$database")" == 600 ]] ||
    { echo 'Backup database settings must be owner-only' >&2; exit 1; }
  env_files+=("--env-file=$database")
fi
env_files+=("--env-file=$settings")
# Load the same protected settings for manual, scheduled and deployment backups.
# Do not forward Ansible or SSH environment values.
runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
runtime_env=(env -i HOME="$HOME" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8
  XDG_RUNTIME_DIR="$runtime_dir" DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$runtime_dir/bus}")


case "${1:-}" in
  reconcile-restored-journal|reconcile-restored-absence)
    umask 077
    state="$HOME/.local/state/codexia-deploy"
    [[ -d "$state" && ! -L "$state" && -O "$state" && "$(stat -c %a -- "$state")" == 700 ]] ||
      { echo 'Backup reconciliation requires private push state' >&2; exit 1; }
    lock="$state/host.lock"
    [[ ! -L "$lock" && ( ! -e "$lock" || ( -f "$lock" && -O "$lock" ) ) ]] || exit 1
    exec 9>>"$lock"
    flock --exclusive --nonblock 9 || exit 75
    # The dispatch service is static; the resident executor of an earlier release may still be installed.
    for unit in codexia-backup-dispatch.{path,timer,service} codexia-backup-executor.service; do
      unit_state="$(systemctl --user show "$unit" --property=ActiveState --value)"
      unit_enablement="$(systemctl --user show "$unit" --property=UnitFileState --value)"
      [[ ( "$unit_state" == inactive || "$unit_state" == failed ) && "$unit_enablement" != enabled ]] ||
        { echo 'Stop and disable the backup dispatch path and timer before reconciling a restored journal' >&2; exit 1; }
    done
    if [[ "$1" == reconcile-restored-journal ]]; then
      [[ $# == 4 ]] || exit 1
      "${runtime_env[@]}" "$HOME/.local/bin/codexia-preflight-observe" verify-restored-journal "$3" "$4"
    fi
    ;;
  deploy-check)
    [[ $# == 1 ]] || { echo 'Invalid Restic backup preflight' >&2; exit 1; }
    revision="$("${runtime_env[@]}" "$node" "${env_files[@]}" "$entrypoint" deploy-active-revision)" || {
      echo 'Active Restic backup settings are unavailable' >&2
      exit 1
    }
    [[ "$revision" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid active Restic revision' >&2; exit 1; }
    exec "${runtime_env[@]}" "$HOME/.local/bin/codexia-backup-runner" deploy-check "$revision"
    ;;
  deploy-backup)
    [[ $# == 2 && "$2" =~ ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$ ]] || {
      echo 'Invalid Restic deployment backup request' >&2
      exit 1
    }
    lock="$HOME/.local/state/codexia-deploy/host.lock"
    [[ -e /proc/self/fd/9 && "$(stat -Lc '%d:%i' -- /proc/self/fd/9)" == "$(stat -Lc '%d:%i' -- "$lock")" ]] || {
      echo 'Restic deployment backup requires the canonical host lock' >&2
      exit 1
    }
    flock --unlock 9 || { echo 'Could not hand the host lock to systemd' >&2; exit 1; }
    unit="codexia-backup-deploy@$2.service"
    "${runtime_env[@]}" systemctl --user reset-failed "$unit" >/dev/null 2>&1 || :
    status=0
    "${runtime_env[@]}" systemctl --user --wait start "$unit" || status=$?
    flock --exclusive --timeout 60 9 || { echo 'Could not reacquire the deployment lock after backup' >&2; exit 1; }
    [[ "$status" == 0 ]] || exit "$status"
    exec "${runtime_env[@]}" "$node" "${env_files[@]}" "$entrypoint" deploy-restic-receipt "$2"
    ;;
esac
exec "${runtime_env[@]}" "$node" "${env_files[@]}" "$entrypoint" "$@"
