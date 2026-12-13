#!/usr/bin/env bash
# Real app lifecycle acceptance on an isolated Ubuntu 26.04 GitHub-hosted runner.
set -Eeuo pipefail
umask 077
repo_root=$(git rev-parse --show-toplevel)
source "$repo_root/deploy/ansible/test-publication-gate-fixture.sh"
[[ "${GITHUB_REPOSITORY:-}" =~ ^[A-Za-z0-9-]+/codexia$ ]] || exit 1
image_owner="${GITHUB_REPOSITORY%/*}"
image_repository="ghcr.io/${image_owner,,}/codexia-backend"
fixture_image_repository="localhost:5000/${image_owner,,}/codexia-backend"
report=${CODEXIA_LIFECYCLE_REPORT_FILE:?}
evidence=${CODEXIA_LIFECYCLE_EVIDENCE_FILE:?}
source_sha=${CODEXIA_LIFECYCLE_SOURCE_SHA:?}
tmp=$(mktemp -d "$RUNNER_TEMP/codexia-lifecycle.XXXXXX")
fixture_user=codexia
fixture_uid=22001
fixture_gid=22001
fixture_home=/home/codexia
manager_dropin_dir="/run/systemd/system/user@${fixture_uid}.service.d"
manager_dropin="$manager_dropin_dir/10-codexia-lifecycle-ci.conf"
environment_generator_dir=/run/systemd/user-environment-generators
environment_generator="$environment_generator_dir/99-codexia-lifecycle-xdg-$fixture_uid"
environment_generator_dir_created=false
environment_generator_installed=false
fixture_ip=''
backup_mounted=false
build_context=''
fixture_image=''
manager_configured=false
registry_configured=false
user_created=false
system_config_created=false
runtime_ready=false
cleanup_status=0
declare -A mitogen_traversal_paths=()

# Mitogen's local become needs directory traversal but not content access.
# This is restricted to the disposable numeric UID and runner-owned directories.
grant_mitogen_traversal() {
  [[ "${ANSIBLE_STRATEGY:-}" == mitogen_linear ]] || {
    echo 'Lifecycle CI must use the pinned mitogen_linear strategy' >&2
    exit 1
  }
  local dir
  for dir in "$repo_root/deploy/ansible" "$tmp"; do
    while [[ "$dir" != /home && "$dir" != / ]]; do
      if [[ -d "$dir" && -O "$dir" && ! -L "$dir" && ! -v mitogen_traversal_paths["$dir"] ]]; then
        sudo setfacl -m "u:$fixture_uid:--x" "$dir"
        mitogen_traversal_paths["$dir"]=1
      fi
      dir=${dir%/*}
      [[ -n "$dir" ]] || dir=/
    done
  done
}

set_state() {
  node - "$report" "$1" "$2" "${3:-}" <<'NODE'
const fs=require('node:fs');
const [path,key,status,detail]=process.argv.slice(2);
const value=JSON.parse(fs.readFileSync(path,'utf8'));
value.states[key]={status,...(detail?{detail}:{}),updatedAt:new Date().toISOString()};
value.updatedAt=new Date().toISOString();
fs.writeFileSync(path,JSON.stringify(value,null,2)+'\n',{mode:0o600});
NODE
}
mark_fixture_unavailable() {
  local reason=$1 key
  for key in first_activation same_digest_reapply compatible_update failed_candidate_rollback \
    durable_interruption_recovery database_volume_writer_quadlet_release_continuity schema_change_update schema_change_failure_hold schema_change_held_resume backup_remote_filesystem \
    better_auth_activation better_auth_same_digest better_auth_compatible_update better_auth_rollback; do
    set_state "$key" CAPABILITY_UNAVAILABLE "$reason"
  done
  set_state fixture_cleanup PASS 'no remaining fixture resources required cleanup'
}
append_observation() {
  node - "$report" "$1" "$2" <<'NODE'
const fs=require('node:fs');
const [path,key,json]=process.argv.slice(2);
const value=JSON.parse(fs.readFileSync(path,'utf8'));
value.observations ||= {};
(value.observations[key] ||= []).push(JSON.parse(json));
value.updatedAt=new Date().toISOString();
fs.writeFileSync(path,JSON.stringify(value,null,2)+'\n',{mode:0o600});
NODE
}
monotonic_ms() {
  python3 -c 'import time; print(time.monotonic_ns() // 1_000_000)'
}
record_phase_timing() {
  local key=$1 started=$2 duration
  duration=$(( $(monotonic_ms) - started ))
  (( duration >= 0 )) || { echo "Invalid phase duration: $key" >&2; return 1; }
  node - "$report" "$key" "$duration" <<'PHASE'
const fs=require('node:fs');const [p,key,ms]=process.argv.slice(2);
const r=JSON.parse(fs.readFileSync(p,'utf8'));
r.timings ||= {};r.timings.phases ||= {};
r.timings.phases[key]={durationMs:Number(ms)};
fs.writeFileSync(p,JSON.stringify(r,null,2)+'\n',{mode:0o600});
PHASE
  echo "LIFECYCLE_TIMING ${key}=${duration}ms"
}
redact_log() {
  local source=$1 target=$2
  sed -E \
    -e 's/(Bearer )[A-Za-z0-9._~-]+/\1[REDACTED]/g' \
    -e 's/(fixture-(auth|tunnel)-token-)[A-Za-z0-9]+/\1[REDACTED]/g' \
    -e 's#((postgres(ql)?|mysql|redis)://[^:/@]+:)[^@/[:space:]]+@#\1[REDACTED]@#Ig' \
    -e 's/((password|token)(_file)?[=: ]+)[^[:space:]]+/\1[REDACTED]/Ig' \
    "$source" | tail -n 400 > "$target"
}
capture_failure_runtime() {
  local context="$tmp/runtime-failure.log" unit name
  {
    printf 'Rootless systemd unit state\n'
    for unit in codexia-api.service codexia-db.service; do
      printf 'UNIT=%s\n' "$unit"
      rootless_systemctl show --no-pager --property=LoadState,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus "$unit" 2>&1 || true
    done
    printf '\nRootless container state\n'
    rootless_podman ps --all --format '{{.Names}} {{.Status}} {{.Image}}' 2>&1 || true
    for name in codexia-api codexia-db codexia-backup-sshfs codexia-lifecycle-registry; do
      if rootless_podman container exists "$name" >/dev/null 2>&1; then
        printf '\nContainer log tail: %s\n' "$name"
        rootless_podman logs --tail 60 "$name" 2>&1 || true
      fi
    done
    printf '\nRecent rootless service warnings and errors\n'
    rootless journalctl --user --no-pager --since='5 minutes ago' --priority=warning \
      -u codexia-api.service -u codexia-db.service 2>&1 || true
    printf '\nBackup mount state\n'
    rootless findmnt -T "$fixture_home/.local/state/codexia-backup-mount" -n -o FSTYPE,SOURCE 2>&1 || true
    rootless find "$fixture_home/.local/state/codexia-backup-mount" -mindepth 1 -maxdepth 2 -printf '%P %y\n' 2>&1 || true
  } > "$context" 2>&1
  redact_log "$context" "$RUNNER_TEMP/codexia-push-app-lifecycle/runtime-failure-bounded.log"
}
cleanup_failed() {
  cleanup_status=1
  printf 'Cleanup check failed at script line %s: %s\n' "$1" "${2:-unspecified check}" >> "$tmp/cleanup-errors.log"
}
record_failure() {
  local status=$1 line=$2 command=$3 latest_log='' log
  trap - ERR
  [[ -n "$command" ]] || command='unknown command'
  node - "$report" "$status" "$line" "$command" <<'FAILURE'
const fs=require('node:fs');const [path,status,line,command]=process.argv.slice(2);const r=JSON.parse(fs.readFileSync(path,'utf8'));r.failure={exitCode:Number(status),line:Number(line),command:command.replace(/(Bearer\s+)[A-Za-z0-9._~-]+/giu,'$1[REDACTED]').replace(/((password|token)(_file)?[=: ]+)[^\s]+/giu,'$1[REDACTED]').replace(/(fixture-(auth|tunnel)-token-)[A-Za-z0-9]+/giu,'$1[REDACTED]').slice(0,500)};r.updatedAt=new Date().toISOString();fs.writeFileSync(path,JSON.stringify(r,null,2)+'\n',{mode:0o600});
FAILURE
  printf 'Lifecycle fixture failed at line %s (exit %s): %s\n' "$line" "$status" \
    "$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).failure.command' "$report")" >&2
  if [[ "$runtime_ready" == true ]]; then capture_failure_runtime; fi
  for log in "$tmp"/*.log; do
    [[ -f "$log" ]] || continue
    if [[ -z "$latest_log" || "$log" -nt "$latest_log" ]]; then latest_log=$log; fi
  done
  if [[ -n "$latest_log" ]]; then
    local bounded="$RUNNER_TEMP/codexia-push-app-lifecycle/failure-bounded.log"
    redact_log "$latest_log" "$bounded"
    printf '%s\n' "Last sanitized fixture log ($latest_log):" >&2
    cat "$bounded" >&2
  fi
  return "$status"
}
run_playbook() {
  local vars=$1 name=$2 status=0
  local -a shared_vars=()
  if [[ -n ${3:-} ]]; then shared_vars=(--extra-vars "@$3"); fi
  local started_ms elapsed_ms
  started_ms=$(monotonic_ms)
  ANSIBLE_LOCAL_TEMP="$tmp/ansible-local" "$ANSIBLE_PLAYBOOK" -i "$tmp/inventory.yml" \
    "$repo_root/deploy/ansible/site.yml" --extra-vars codexia_lifecycle_profile_backup=true "${shared_vars[@]}" --extra-vars "@$vars" >"$tmp/$name.log" 2>&1 || status=$?
  elapsed_ms=$(( $(monotonic_ms) - started_ms ))
  echo "LIFECYCLE_ANSIBLE_TIMING stage=$name duration_ms=$elapsed_ms status=$status"
  # The existing CI-only aggregate callback already measures task durations,
  # but playbook stdout is captured in a fixture log. Export only its bounded
  # timing records so the real critical path is visible without exposing task
  # arguments, results, credentials or the rest of the playbook output.
  local profile_line profile_ms profile_task
  while IFS= read -r profile_line; do
    if [[ "$profile_line" =~ ^CODEXIA_ANSIBLE_TASK_TIME[[:space:]]duration_ms=([0-9]+)[[:space:]]task=(.*)$ ]]; then
      profile_ms="${BASH_REMATCH[1]}"
      profile_task="${BASH_REMATCH[2]}"
      printf 'LIFECYCLE_ANSIBLE_TASK_TIMING stage=%s duration_ms=%s task=%s\n' "$name" "$profile_ms" "$profile_task"
    elif [[ "$profile_line" =~ ^CODEXIA_ANSIBLE_SUMMARY[[:space:]]task_count=([0-9]+)[[:space:]]duration_ms=([0-9]+)[[:space:]]top20_duration_ms=([0-9]+)[[:space:]]tail_duration_ms=([0-9]+)$ ]]; then
      printf 'LIFECYCLE_ANSIBLE_SUMMARY stage=%s task_count=%s duration_ms=%s top20_duration_ms=%s tail_duration_ms=%s\n' \
        "$name" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"
    elif [[ "$profile_line" =~ ^CODEXIA_ANSIBLE_CATEGORY_TIME[[:space:]]category=([a-z_]+)[[:space:]]task_count=([0-9]+)[[:space:]]duration_ms=([0-9]+)$ ]]; then
      printf 'LIFECYCLE_ANSIBLE_CATEGORY_TIMING stage=%s category=%s task_count=%s duration_ms=%s\n' \
        "$name" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
    fi
  done < "$tmp/$name.log"
  local timings="$fixture_home/.local/state/codexia-deploy/backup-release.timings"
  local phase seconds
  if rootless test -f "$timings"; then
    rootless cat "$timings" > "$tmp/backup-release.timings" || return 1
    rootless rm -- "$timings" || return 1
    while read -r phase seconds; do
      [[ "$phase" =~ ^(extract_release|validate_release|stop_worker|recover_worker|start_worker)$ &&
         "$seconds" =~ ^[0-9]+[.][0-9]{3}$ ]] || return 1
      echo "LIFECYCLE_BACKUP_TIMING stage=$name phase=$phase seconds=$seconds" |
        tee -a "$RUNNER_TEMP/codexia-push-app-lifecycle/backup-release-timings-bounded.log"
    done < "$tmp/backup-release.timings"
  fi
  timings="$fixture_home/.local/state/codexia-deploy/deploy-transaction.timings"
  local duration_ms
  if rootless test -f "$timings"; then
    rootless cat "$timings" > "$tmp/deploy-transaction.timings" || return 1
    rootless rm -- "$timings" || return 1
    while read -r phase duration_ms; do
      [[ "$phase" =~ ^(lock_acquire|locked_admission|reapply|backup_admission|transaction_prepare|quiesce|backup|schema_maintenance|auth_schema|candidate_start|publication|commit|failed_transition|rollback|detail_(quiesce_stop|schema_maintenance|candidate_(install|reload|start|inspect)|rollback_(total|gate_close|stop|install|reload|reset_failed|start|inspect|gate_open|release|backup|cleanup)))$ &&
         "$duration_ms" =~ ^[0-9]+$ ]] || return 1
      echo "LIFECYCLE_DEPLOY_TIMING stage=$name phase=$phase duration_ms=$duration_ms" |
        tee -a "$RUNNER_TEMP/codexia-push-app-lifecycle/deploy-transaction-timings-bounded.log"
    done < "$tmp/deploy-transaction.timings"
  fi
  redact_log "$tmp/$name.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/$name-bounded.log"
  if (( status != 0 )); then
    tail -80 "$RUNNER_TEMP/codexia-push-app-lifecycle/$name-bounded.log" >&2
  fi
  return "$status"
}
rootless() {
  sudo -u "$fixture_user" env HOME="$fixture_home" XDG_CONFIG_HOME="$fixture_home/.config" \
    XDG_DATA_HOME="$fixture_home/.local/share" XDG_STATE_HOME="$fixture_home/.local/state" \
    XDG_RUNTIME_DIR="/run/user/$fixture_uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$fixture_uid/bus" \
    CODEXIA_IMAGE_REPOSITORY="$image_repository" \
    CODEXIA_TARGET_REPOSITORY="$GITHUB_REPOSITORY" CODEXIA_TARGET_REPOSITORY_ID="$GITHUB_REPOSITORY_ID" \
    CODEXIA_TARGET_OWNER_ID="$GITHUB_REPOSITORY_OWNER_ID" \
    /bin/bash -c 'cd "$HOME" && exec "$@"' bash "$@"
}
rootless_podman() { rootless /usr/bin/podman "$@"; }
rootless_systemctl() { rootless /usr/bin/systemctl --user "$@"; }
run_deploy() {
  local key=$1 approvals=${2:-false} fault_path=${3:-}
  local log_name=${4:-deploy-$key-$RANDOM} extra_vars=${5:-}
  if [[ -n "$extra_vars" && ! -r "$extra_vars" ]]; then
    echo "Missing lifecycle fixture variable file: $extra_vars" >&2
    return 1
  fi
  cat > "$tmp/deploy-vars.yml" <<YAML
codexia_stage: deploy-lifecycle-fixture
codexia_service_user: codexia
codexia_service_uid: $fixture_uid
codexia_service_home: /home/codexia
codexia_lifecycle_verification_file: "$evidence"
codexia_lifecycle_candidate_key: "$key"
codexia_initial_install_approved: $approvals
codexia_database_initialization_approved: $approvals
$(if [[ -n "$fault_path" ]]; then printf 'codexia_lifecycle_fault_path: "%s"\n' "$fault_path"; fi)
$(if [[ -n "$extra_vars" ]]; then cat "$extra_vars"; fi)
YAML
  local begin_ms elapsed_ms status=0
  begin_ms=$(monotonic_ms)
  run_playbook "$tmp/deploy-vars.yml" "$log_name" || status=$?
  elapsed_ms=$(( $(monotonic_ms) - begin_ms ))
  node - "$report" "$log_name" "$elapsed_ms" "$status" <<'TIMING'
const fs=require('node:fs');const [p,label,ms,exit]=process.argv.slice(2);const r=JSON.parse(fs.readFileSync(p,'utf8'));
r.timings ||= {}; (r.timings.ansible ||= []).push({label,durationMs:Number(ms),exitCode:Number(exit)});
fs.writeFileSync(p,JSON.stringify(r,null,2)+'\n',{mode:0o600});
TIMING
  return "$status"
}
observe_runtime() {
  local key=$1 role=$2 container_id image_id
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]
  curl --noproxy '*' --fail --silent --show-error --max-time 3 http://127.0.0.1:18080/health/ready >/dev/null
  assert_fixture_management_continues
  rootless_podman exec codexia-api node -e 'fetch("http://127.0.0.1:3000/health/ready").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' >/dev/null
  # No positional observation fields: the real fixture user collects an
  # allowlisted JSON snapshot and the shared evaluator checks it on stdin.
  rootless "$(command -v node)" "$repo_root/scripts/deployment/lifecycle/observe-runtime.mjs" "$fixture_home" |
    node "$repo_root/scripts/deployment/lifecycle/record-runtime-continuity.mjs" "$report" "$evidence" "$key" "$role"
  # Startup metrics are diagnostic and independent from the certified snapshot.
  container_id=$(rootless_podman inspect --format '{{.Id}}' codexia-api)
  image_id=$(rootless_podman inspect --format '{{.Image}}' codexia-api)
  # OCI health history is diagnostic only. Do not export probe output or
  # container environment; missing/rotated observations are explicit.
  if ! rootless_podman inspect --format '{{json .Created}}|{{json .State.StartedAt}}|{{json .State.Health.Log}}' "$container_id" |
    node "$repo_root/scripts/performance/oci-startup.mjs" "$key" "$container_id" |
    tee -a "$RUNNER_TEMP/codexia-push-app-lifecycle/oci-startup-bounded.log"; then
    echo "OCI health history unavailable for $key" >&2
  fi
  # Collect only fixed startup milestones after the existing runtime proof.
  # Performance evidence is separate from acceptance and must not leak logs.
  local api_timestamps api_unit_timestamps
  if api_timestamps=$(rootless_podman inspect --format '{{json .Created}}|{{json .State.StartedAt}}' "$container_id") &&
     api_unit_timestamps=$(rootless_systemctl show --property=InactiveExitTimestampMonotonic --property=ActiveEnterTimestampMonotonic codexia-api.service) &&
     rootless_podman logs --tail 1000 "$container_id" 2>&1 |
       node "$repo_root/scripts/performance/api-startup.mjs" capture "$report" "$evidence" "$key" "$role" "$container_id" "$image_id" "$api_timestamps" "$api_unit_timestamps"; then
    :
  else
    echo "API startup profile collection unavailable for $key" >&2
  fi
}
cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if [[ -n "${s3_prepare_pid:-}" ]]; then
    kill -TERM "$s3_prepare_pid" 2>/dev/null || true
    wait "$s3_prepare_pid" 2>/dev/null || true
  fi
  if [[ "$backup_mounted" == true ]] || rootless mountpoint -q "$fixture_home/.local/state/codexia-backup-mount" 2>/dev/null; then
    rootless fusermount3 -u "$fixture_home/.local/state/codexia-backup-mount" || cleanup_failed "$LINENO" 'SSHFS unmount'
    rootless mountpoint -q "$fixture_home/.local/state/codexia-backup-mount" && cleanup_failed "$LINENO" 'SSHFS mount remains'
  fi
  cleanup_fixture_management || cleanup_failed "$LINENO" 'publication-gate fixture removal'
  if [[ "$runtime_ready" == true ]] && getent passwd "$fixture_user" >/dev/null 2>&1; then
    rootless_systemctl stop codexia-backup-executor.service codexia-api.service codexia-db.service >/dev/null 2>&1 || true
    local name rc
    for name in codexia-api codexia-db codexia-lifecycle-registry codexia-backup-sshfs codexia-auth-registration codexia-lifecycle-proxy; do
      rc=0; rootless_podman container exists "$name" >/dev/null 2>&1 || rc=$?
      if (( rc == 0 )); then rootless_podman rm -f "$name" >/dev/null 2>&1 || true; fi
      rc=0; rootless_podman container exists "$name" >/dev/null 2>&1 || rc=$?
      (( rc == 1 )) || cleanup_failed "$LINENO" "$name container absence verification"
    done
    for name in codexia-postgres codexia-data; do
      rc=0; rootless_podman volume exists "$name" >/dev/null 2>&1 || rc=$?
      if (( rc == 0 )); then rootless_podman volume rm "$name" >/dev/null 2>&1 || cleanup_failed "$LINENO" "$name volume removal"; fi
      rc=0; rootless_podman volume exists "$name" >/dev/null 2>&1 || rc=$?
      (( rc == 1 )) || cleanup_failed "$LINENO" "$name volume absence verification"
    done
    for name in codexia-data codexia codexia-lifecycle-backup; do
      rc=0; rootless_podman network exists "$name" >/dev/null 2>&1 || rc=$?
      if (( rc == 0 )); then rootless_podman network rm "$name" >/dev/null 2>&1 || cleanup_failed "$LINENO" "$name network removal"; fi
      rc=0; rootless_podman network exists "$name" >/dev/null 2>&1 || rc=$?
      (( rc == 1 )) || cleanup_failed "$LINENO" "$name network absence verification"
    done
    for name in codexia-backup-api-database-url codexia-postgres-admin-password codexia-postgres-app-password \
      codexia-auth-database-url codexia-auth-secret codexia-oidc-client-secret codexia-oauth-introspection-client-secret; do
      rc=0; rootless_podman secret exists "$name" >/dev/null 2>&1 || rc=$?
      if (( rc == 0 )); then rootless_podman secret rm "$name" >/dev/null 2>&1 || cleanup_failed "$LINENO" "$name secret removal"; fi
      rc=0; rootless_podman secret exists "$name" >/dev/null 2>&1 || rc=$?
      (( rc == 1 )) || cleanup_failed "$LINENO" "$name secret absence verification"
    done
    if [[ -n "$build_context" ]] && rootless test -d "$build_context"; then
      rootless rm -r "$build_context" || cleanup_failed "$LINENO"
      rootless test ! -e "$build_context" || cleanup_failed "$LINENO"
    fi
  fi
  # The alias is a disposable network-namespace address used by the canonical
  # backup destination guard, not the SSH transport endpoint.
  if [[ -n "$fixture_ip" ]]; then
    sudo sed -i "\\|^${fixture_ip//./\\.} codexia-backup-fixture$|d" /etc/hosts || cleanup_failed "$LINENO" 'SSHFS fixture host mapping removal'
    grep -Fxq "$fixture_ip codexia-backup-fixture" /etc/hosts && cleanup_failed "$LINENO" 'SSHFS fixture host mapping remains'
  fi
  if [[ "$registry_configured" == true ]]; then
    rootless rm -f "$fixture_home/.config/containers/registries.conf" || cleanup_failed "$LINENO"
    rootless test ! -e "$fixture_home/.config/containers/registries.conf" || cleanup_failed "$LINENO"
  fi
  if [[ "$environment_generator_installed" == true ]]; then
    sudo rm -f -- "$environment_generator" || cleanup_failed "$LINENO"
    [[ ! -e "$environment_generator" && ! -L "$environment_generator" ]] || cleanup_failed "$LINENO"
  fi
  if [[ "$environment_generator_dir_created" == true ]]; then
    sudo rmdir -- "$environment_generator_dir" 2>/dev/null || cleanup_failed "$LINENO"
  fi
  if [[ "$manager_configured" == true ]]; then
    if [[ -e "$manager_dropin" || -L "$manager_dropin" ]]; then sudo rm -f "$manager_dropin" || cleanup_failed "$LINENO"; fi
    if [[ -d "$manager_dropin_dir" ]]; then sudo rmdir "$manager_dropin_dir" 2>/dev/null || cleanup_failed "$LINENO"; fi
    sudo systemctl daemon-reload || cleanup_failed "$LINENO"
    [[ ! -e "$manager_dropin" && ! -d "$manager_dropin_dir" ]] || cleanup_failed "$LINENO"
  fi
  if [[ "$user_created" == true ]]; then
    if getent passwd "$fixture_user" >/dev/null 2>&1; then
      sudo loginctl disable-linger "$fixture_user" || cleanup_failed "$LINENO"
      sudo systemctl stop "user@${fixture_uid}.service" || true
      sudo loginctl kill-user "$fixture_user" 2>/dev/null || true
      sudo userdel --remove "$fixture_user" || cleanup_failed "$LINENO"
    fi
    if getent group "$fixture_user" >/dev/null 2>&1; then sudo groupdel "$fixture_user" || cleanup_failed "$LINENO"; fi
    sudo sed -i '/^codexia:/d' /etc/subuid /etc/subgid || cleanup_failed "$LINENO"
    getent passwd "$fixture_user" >/dev/null 2>&1 && cleanup_failed "$LINENO"
    getent passwd "$fixture_uid" >/dev/null 2>&1 && cleanup_failed "$LINENO"
    getent group "$fixture_user" >/dev/null 2>&1 && cleanup_failed "$LINENO"
    getent group "$fixture_gid" >/dev/null 2>&1 && cleanup_failed "$LINENO"
    [[ ! -e "$fixture_home" ]] || cleanup_failed "$LINENO"
    grep -q '^codexia:' /etc/subuid /etc/subgid && cleanup_failed "$LINENO"
  fi
  if [[ "$system_config_created" == true ]]; then
    sudo rm -rf -- /etc/codexia || cleanup_failed "$LINENO"
    [[ ! -e /etc/codexia && ! -L /etc/codexia ]] || cleanup_failed "$LINENO"
  fi
  local acl_path
  for acl_path in "${!mitogen_traversal_paths[@]}"; do
    sudo setfacl -x "u:$fixture_uid" "$acl_path" || cleanup_failed "$LINENO" 'Mitogen directory traversal ACL removal'
  done
  if [[ -f "$tmp/cleanup-errors.log" ]]; then
    redact_log "$tmp/cleanup-errors.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/cleanup-errors-bounded.log"
  fi
  if [[ -n "${backend_prefetch_pid:-}" ]]; then
    kill "$backend_prefetch_pid" 2>/dev/null || true
    wait "$backend_prefetch_pid" 2>/dev/null || true
  fi
  rm -rf -- "$tmp" || cleanup_failed "$LINENO"
  node - "$report" "$status" "$cleanup_status" <<'NODE'
const fs=require('node:fs');const [path,status,cleanup]=process.argv.slice(2);try{const r=JSON.parse(fs.readFileSync(path,'utf8'));r.cleanup={status:Number(cleanup)===0?'PASS':'FAIL',exitCode:Number(cleanup)};r.states ||= {};if(Number(cleanup)===0)r.states.fixture_cleanup={status:'PASS',detail:'fixture resources removed'};else r.states.fixture_cleanup={status:'FAIL',detail:'fixture cleanup left a resource or mount'};if(Number(status)!==0&&r.states.backup_remote_filesystem?.status==='IN_PROGRESS')r.states.backup_remote_filesystem={status:'NOT_CHECKED',detail:'deployment did not reach backup artifact creation'};r.logs=fs.readdirSync(require('node:path').dirname(path)).filter(name=>name.endsWith('-bounded.log')).map(name=>({file:name,redacted:true}));if(Number(cleanup)!==0)r.status='FAIL';else if(Number(status)===78)r.status='NOT_CHECKED';else if(Number(status)!==0)r.status=r.status==='NOT_CHECKED'?'NOT_CHECKED':'FAIL';else {const app=['first_activation','same_digest_reapply','compatible_update','failed_candidate_rollback','durable_interruption_recovery','database_volume_writer_quadlet_release_continuity','schema_change_update','schema_change_failure_hold','schema_change_held_resume','backup_remote_filesystem','backup_host_lifecycle','s3_restore_lifecycle'];const auth=['better_auth_activation','better_auth_same_digest','better_auth_compatible_update','better_auth_rollback'];const required=r.scenario==='app'?app:r.scenario==='auth'?auth:[];r.status=required.length>0&&[...required,'fixture_cleanup'].every(key=>r.states[key]?.status==='PASS')?'PASS':'NOT_CHECKED';}fs.writeFileSync(path,JSON.stringify(r,null,2)+'\n',{mode:0o600});}catch{}
NODE
  if (( status == 0 && cleanup_status != 0 )); then status=$cleanup_status; fi
  # A job must never be green when a required transition is NOT_CHECKED.
  if (( status == 0 )) && ! node -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.exit(r.status==="PASS"?0:1)' "$report"; then
    echo 'Lifecycle report has unverified required transitions' >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT

mkdir -p "$(dirname "$report")"
node - "$report" "$source_sha" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" <<'NODE'
const fs=require('node:fs');const [path,sha,run,attempt]=process.argv.slice(2);const scenario=process.env.CODEXIA_LIFECYCLE_SCENARIO;const states={};for(const key of ['first_activation','same_digest_reapply','compatible_update','failed_candidate_rollback','durable_interruption_recovery','database_volume_writer_quadlet_release_continuity','schema_change_update','schema_change_failure_hold','schema_change_held_resume','backup_remote_filesystem','backup_host_lifecycle','s3_restore_lifecycle','better_auth_activation','better_auth_same_digest','better_auth_compatible_update','better_auth_rollback','fixture_cleanup'])states[key]={status:'NOT_CHECKED'};fs.mkdirSync(require('node:path').dirname(path),{recursive:true,mode:0o700});fs.writeFileSync(path,JSON.stringify({schemaVersion:1,sourceSha:sha,runId:Number(run),runAttempt:Number(attempt),scenario,status:'IN_PROGRESS',states,images:[],observations:{},timings:{},logs:[],capabilities:{},createdAt:new Date().toISOString()},null,2)+'\n',{mode:0o600});
NODE
trap 'record_failure "$?" "${BASH_LINENO[0]:-0}" "$BASH_COMMAND"' ERR
set_state first_activation NOT_CHECKED 'runtime fixture not started'
bootstrap_started=$(monotonic_ms)
if [[ "${GITHUB_ACTIONS:-}" != true ]]; then
  mark_fixture_unavailable 'execution is not on an isolated GitHub Actions runner'
  exit 78
elif [[ "$(lsb_release -rs)" != 26.04 ]]; then
  mark_fixture_unavailable 'runner is not Ubuntu 26.04'
  exit 78
elif [[ ! -e /dev/fuse ]]; then
  mark_fixture_unavailable 'FUSE device is unavailable for the required SSHFS backup endpoint'
  exit 78
fi
for cmd in sudo podman systemctl loginctl ssh ssh-keygen sshfs fusermount3 ansible-playbook age age-keygen \
  newuidmap newgidmap fuse-overlayfs slirp4netns pasta ip findmnt flock sha256sum sync stat getent mountpoint curl lsb_release node; do
  command -v "$cmd" >/dev/null || { mark_fixture_unavailable "$cmd unavailable"; exit 78; }
done
sudo -n true || { mark_fixture_unavailable 'non-interactive sudo is unavailable for disposable host provisioning'; exit 78; }
if getent passwd "$fixture_user" >/dev/null 2>&1 || getent passwd "$fixture_uid" >/dev/null 2>&1 || \
   getent group "$fixture_user" >/dev/null 2>&1 || getent group "$fixture_gid" >/dev/null 2>&1 || \
   grep -q '^codexia:' /etc/subuid /etc/subgid || [[ -e "$fixture_home" || -e "$manager_dropin" || -d "$manager_dropin_dir" || -e "$environment_generator" || -L "$environment_generator" ]]; then
  set_state fixture_cleanup NOT_CHECKED 'refused to adopt a pre-existing fixture identity, subordinate ID mapping, home or systemd drop-in'
  exit 1
fi
if [[ -e /etc/codexia || -L /etc/codexia ]]; then
  set_state fixture_cleanup NOT_CHECKED 'refused to replace pre-existing /etc/codexia state'
  exit 1
fi

# Exact-source archive acquisition is independent of host/DB provisioning.
# This child writes only a private archive and run-bound receipt, not outcome.json.
export CODEXIA_LIFECYCLE_PREFETCH_DIR="$tmp/backend-prefetch"
backend_prefetch_started=$(monotonic_ms)
node "$repo_root/scripts/deployment/lifecycle/app.mjs" prefetch >"$tmp/backend-prefetch.log" 2>&1 &
backend_prefetch_pid=$!

# An explicit local inventory lets every stage execute the same site.yml with
# separate run-bound variables, as the production SSH inventory does.
cat > "$tmp/inventory.yml" <<YAML
all:
  children:
    codexia:
      hosts:
        localhost:
          ansible_connection: local
          ansible_python_interpreter: /usr/bin/python3
      vars:
        codexia_service_user: codexia
        codexia_service_group: codexia
        codexia_service_uid: $fixture_uid
        codexia_service_gid: $fixture_gid
        codexia_service_home: /home/codexia
YAML

# Install the manager environment before the host stage starts lingering services.
manager_configured=true
sudo install -d -m 0755 "$manager_dropin_dir"
cat <<MANAGER_CONF | sudo tee "$manager_dropin" >/dev/null
[Service]
Environment=HOME=$fixture_home
Environment=XDG_CONFIG_HOME=$fixture_home/.config
Environment=XDG_RUNTIME_DIR=/run/user/$fixture_uid
MANAGER_CONF
# Quadlet's user generator reads the manager's generated environment, not
# just this shell's imported values. Reuse the Base Runtime CI fixture contract.
if [[ ! -d "$environment_generator_dir" ]]; then
  sudo install -d -m 0755 "$environment_generator_dir"
  environment_generator_dir_created=true
fi
sudo install -m 0755 /dev/null "$environment_generator"
environment_generator_installed=true
cat <<ENV_GENERATOR | sudo tee "$environment_generator" >/dev/null
#!/bin/sh
if [ "\$(id -u)" = "$fixture_uid" ]; then
  printf '%s\\n' 'XDG_CONFIG_HOME=$fixture_home/.config' 'XDG_RUNTIME_DIR=/run/user/$fixture_uid'
fi
ENV_GENERATOR
sudo systemctl daemon-reload
# The service receives synthetic credentials only; all secret-bearing output is suppressed.
mkdir -p "$tmp/secrets"
printf '%064d' 1 > "$tmp/secrets/admin"
printf '%064d\n' 2 > "$tmp/secrets/app"
chmod 0600 "$tmp/secrets"/*
ssh-keygen -q -t ed25519 -N '' -f "$tmp/deploy_key"
deploy_public_key=$(cut -d' ' -f1,2 "$tmp/deploy_key.pub")
cat > "$tmp/bootstrap.yml" <<YAML
codexia_stage: bootstrap
codexia_host_approved: true
codexia_create_service_account: true
codexia_deploy_ssh_public_key: "$deploy_public_key"
codexia_secrets_approved: true
codexia_postgres_admin_password_file: "$tmp/secrets/admin"
codexia_postgres_app_password_file: "$tmp/secrets/app"
codexia_base_approved: true
codexia_database_initialization_approved: true
YAML
system_config_created=true
user_created=true
runtime_ready=true
grant_mitogen_traversal
start_fixture_management "$repo_root" "$tmp"
run_playbook "$tmp/bootstrap.yml" bootstrap
[[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == closed ]]
assert_fixture_management_continues
rootless grep -Fxq "restrict $deploy_public_key" "$fixture_home/.ssh/authorized_keys"
service_uid=$(id -u codexia)
[[ "$service_uid" == "$fixture_uid" ]]
# Wait for the actual systemd user-manager unit, not an arbitrary retry delay.
if ! sudo systemctl start "user@${fixture_uid}.service" ||
   ! rootless_systemctl show --property=Version >/dev/null 2>&1; then
  mark_fixture_unavailable 'user systemd manager is unavailable for the configured service identity'
  exit 78
fi
rootless_systemctl import-environment HOME XDG_CONFIG_HOME XDG_RUNTIME_DIR
rootless_systemctl daemon-reload
for expected in "XDG_CONFIG_HOME=$fixture_home/.config" "XDG_RUNTIME_DIR=/run/user/$fixture_uid"; do
  if ! rootless_systemctl show-environment | grep -Fxq "$expected"; then
    echo "Disposable systemd user manager did not retain $expected after environment generation" >&2
    exit 1
  fi
done
if ! rootless_podman info --format '{{.Host.Security.Rootless}}' | grep -Fxq true; then
  mark_fixture_unavailable 'rootless Podman is unavailable for the configured service identity'
  exit 78
fi

podman_version=$(rootless_podman --version | awk '{print $3}')
podman_rootless=$(rootless_podman info --format '{{.Host.Security.Rootless}}')
systemd_version=$(rootless_systemctl --version | head -n 1)
postgres_version=$(rootless_podman exec codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"; psql -X -qAt -U codexia_admin -d codexia -c "SHOW server_version"')
# Podman handles the condition; timeout only bounds an unready fixture.
if ! rootless /usr/bin/timeout 120s /usr/bin/podman wait --interval 250ms --condition healthy codexia-db >/dev/null; then
  echo 'PostgreSQL did not become healthy within the service startup budget' >&2
fi
postgres_health=$(rootless_podman inspect --format '{{.State.Health.Status}}' codexia-db)
if [[ "$postgres_health" != healthy ]]; then
  printf 'PostgreSQL healthcheck did not become healthy (status: %s); health history follows:\n' "$postgres_health" >&2
  rootless_podman inspect --format '{{json .State.Health}}' codexia-db >&2
  exit 1
fi
test "$podman_rootless" = true
node - "$report" "$podman_version" "$podman_rootless" "$systemd_version" "$postgres_version" "$postgres_health" <<'CAPABILITIES'
const fs=require('node:fs');const [path,podman,rootless,systemd,postgres,health]=process.argv.slice(2);const r=JSON.parse(fs.readFileSync(path,'utf8'));r.capabilities={host:{distribution:'Ubuntu 26.04',architecture:process.arch},rootlessPodman:{version:podman,rootless:rootless==='true'},userSystemd:{version:systemd},postgresql:{serverVersion:postgres,health},managementConnector:{status:'LOOPBACK_FIXTURE',reason:'host unit and readiness fixture without an external Cloudflare connection'}};r.updatedAt=new Date().toISOString();fs.writeFileSync(path,JSON.stringify(r,null,2)+'\n',{mode:0o600});
CAPABILITIES

record_phase_timing host_bootstrap "$bootstrap_started"
sshfs_started=$(monotonic_ms)
# Use a dedicated rootless SSHFS server container. Its IP is distinct from host
# interfaces; backup.sh retains its normal remote-filesystem and same-host checks.
rootless_podman network create codexia-lifecycle-backup >/dev/null
ssh-keygen -q -t ed25519 -N '' -f "$tmp/backup_key"
build_context="$fixture_home/.local/state/codexia-lifecycle-build"
# The source-bound fixture is built and SSH-smoked in a separate producer job.
# A unique run key is installed only here, never in the OCI layers or artifact.
: "${CODEXIA_LIFECYCLE_FIXTURE_DIR:?}"
node "$repo_root/scripts/verification/artifacts/sshfs-fixture.mjs" "$CODEXIA_LIFECYCLE_FIXTURE_DIR"
fixture_manifest="$CODEXIA_LIFECYCLE_FIXTURE_DIR/manifest.json"
fixture_image=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).image' "$fixture_manifest")
fixture_image_id=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).imageId' "$fixture_manifest")
rootless mkdir -p "$build_context"
sudo install -o codexia -g codexia -m 0600 "$tmp/backup_key.pub" "$build_context/authorized_keys"
# Bind-mounted authorized_keys must belong to the sshd account (container UID 1000).
# Map ownership through the service user's rootless user namespace, not host root.
rootless_podman unshare chown 1000:1000 "$build_context/authorized_keys"
sudo install -o codexia -g codexia -m 0644 "$CODEXIA_LIFECYCLE_FIXTURE_DIR/sshfs-fixture.tar" "$build_context/sshfs-fixture.tar"
rootless_podman load --input "$build_context/sshfs-fixture.tar" >"$tmp/sshfs-load.log" 2>&1
imported_fixture_image_id=$(rootless_podman image inspect "$fixture_image" --format '{{.Id}}')
if [[ ! "$imported_fixture_image_id" =~ ^(sha256:)?[a-f0-9]{64}$ ]] ||
   [[ "${imported_fixture_image_id#sha256:}" != "${fixture_image_id#sha256:}" ]]; then
  printf 'Imported SSHFS image ID differs: producer=%s consumer=%s\n' "$fixture_image_id" "$imported_fixture_image_id" >&2
  exit 1
fi
rootless_podman run -d --name codexia-backup-sshfs --network codexia-lifecycle-backup \
  -p 127.0.0.1:2222:2222 \
  --volume "$build_context/authorized_keys:/home/codexia-backup/.ssh/authorized_keys:ro" \
  --health-cmd 'test -s /etc/ssh/fixture-host-keys/ssh_host_ed25519_key.pub' \
  --health-interval 1s --health-start-period 5s --health-retries 3 \
  "$fixture_image" >/dev/null
rootless mkdir -p "$fixture_home/.ssh" "$fixture_home/.local/state/codexia-backup-mount"
rootless chmod 0700 "$fixture_home/.ssh"
sudo install -o codexia -g codexia -m 0600 "$tmp/backup_key" "$fixture_home/.ssh/codexia-backup-key"
cat > "$tmp/ssh-config" <<'SSH_CONFIG'
Host codexia-backup-fixture
  HostName 127.0.0.1
  Port 2222
  User codexia-backup
  IdentityFile /home/codexia/.ssh/codexia-backup-key
  IdentitiesOnly yes
  HostKeyAlias codexia-backup-fixture
  UserKnownHostsFile /home/codexia/.ssh/known_hosts
  StrictHostKeyChecking yes
SSH_CONFIG
sudo install -o codexia -g codexia -m 0600 "$tmp/ssh-config" "$fixture_home/.ssh/config"
# The container generates its host key on startup. Its detached run can finish
# before ssh-keygen -A, so wait for the real key instead of racing sshd startup.
if ! rootless /usr/bin/timeout 30s /usr/bin/podman wait --interval 250ms --condition healthy codexia-backup-sshfs >/dev/null ||
   ! rootless_podman exec codexia-backup-sshfs test -s /etc/ssh/fixture-host-keys/ssh_host_ed25519_key.pub; then
  echo 'Prebuilt SSHFS fixture did not generate its SSH host key' >&2
  rootless_podman logs --tail 50 codexia-backup-sshfs >&2 || true
  exit 1
fi
server_key=$(rootless_podman exec codexia-backup-sshfs cat /etc/ssh/fixture-host-keys/ssh_host_ed25519_key.pub)
printf 'codexia-backup-fixture %s\n' "$server_key" > "$tmp/known_hosts"
sudo install -o codexia -g codexia -m 0600 "$tmp/known_hosts" "$fixture_home/.ssh/known_hosts"
if ! rootless ssh -F "$fixture_home/.ssh/config" -o BatchMode=yes codexia-backup-fixture true; then
  echo 'The isolated SSHFS endpoint failed its pinned-key SSH capability check' >&2
  exit 1
fi
# The production backup guard resolves the SSHFS mount *source* and must find
# a non-local peer. Name the actual isolated container address, while SSH
# continues to reach that same container over its mapped 127.0.0.1:2222 port.
fixture_ip=$(rootless_podman inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' codexia-backup-sshfs)
[[ "$fixture_ip" =~ ^([0-9]{1,3}[.]){3}[0-9]{1,3}$ ]] || { echo 'SSHFS container has no verifiable network address' >&2; exit 1; }
printf '%s codexia-backup-fixture\n' "$fixture_ip" | sudo tee -a /etc/hosts >/dev/null
getent ahosts codexia-backup-fixture | awk '{print $1}' | grep -Fxq "$fixture_ip" || {
  echo 'SSHFS fixture hostname did not resolve to its isolated container address' >&2
  exit 1
}

if ! rootless sshfs codexia-backup@codexia-backup-fixture:/backups "$fixture_home/.local/state/codexia-backup-mount" -o reconnect -o ServerAliveInterval=15 -o ServerAliveCountMax=3 2>"$tmp/sshfs.log"; then
  redact_log "$tmp/sshfs.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/sshfs-bounded.log"
  if grep -Eqi 'fuse|operation not permitted|permission denied' "$tmp/sshfs.log"; then
    mark_fixture_unavailable 'SSHFS mount capability is unavailable on this hosted runner'
    exit 78
  fi
  exit 1
fi
backup_mounted=true
rootless mountpoint -q "$fixture_home/.local/state/codexia-backup-mount"
set_state backup_remote_filesystem IN_PROGRESS 'isolated SSHFS container mounted; waiting for the canonical deployment backup'
record_phase_timing sshfs_fixture "$sshfs_started"
age-keygen -o "$tmp/age-identity" >/dev/null
backup_recipient=$(sed -n 's/^# public key: //p' "$tmp/age-identity")
test "$backup_recipient" != ''

# Resolve and verify published images before installing the disposable registry map.
# This keeps public GHCR pulls pointed at GHCR, never at the empty test registry.
prefetch_wait_started=$(monotonic_ms)
if ! wait "$backend_prefetch_pid"; then
  backend_prefetch_pid=''
  redact_log "$tmp/backend-prefetch.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/backend-prefetch-bounded.log"
  echo 'Exact-source Backend prefetch failed' >&2
  exit 1
fi
backend_prefetch_pid=''
record_phase_timing backend_prefetch_elapsed "$backend_prefetch_started"
record_phase_timing backend_prefetch_join_wait "$prefetch_wait_started"
candidate_started=$(monotonic_ms)
node "$repo_root/scripts/deployment/lifecycle/app.mjs" prepare
record_phase_timing backend_candidate "$candidate_started"
registry_started=$(monotonic_ms)

# The service user's OCI registry map points the production image name at a
# disposable local registry. No image or package is published to GHCR.
rootless_podman pull docker.io/library/registry:2 >/dev/null
registry_image_digest=$(rootless_podman image inspect --format '{{json .RepoDigests}}' docker.io/library/registry:2 | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const a=JSON.parse(s);const v=a.find(x=>/^docker\.io\/library\/registry@sha256:[a-f0-9]{64}$/.test(x));if(!v)process.exit(1);console.log(v)})')
rootless_podman run -d --name codexia-lifecycle-registry -p 127.0.0.1:5000:5000 "$registry_image_digest" >/dev/null
cat > "$tmp/registries.conf" <<REGISTRY
unqualified-search-registries = ["docker.io"]
[[registry]]
prefix = "$image_repository"
location = "$fixture_image_repository"
insecure = true
[[registry]]
prefix = "localhost:5000"
location = "localhost:5000"
insecure = true
REGISTRY
registry_configured=true
sudo install -o codexia -g codexia -m 0600 "$tmp/registries.conf" "$fixture_home/.config/containers/registries.conf"
# Retry the live HTTP readiness result, not elapsed time.
curl --fail --silent --retry 20 --retry-all-errors --retry-connrefused \
  --retry-delay 1 --connect-timeout 2 --max-time 3 http://127.0.0.1:5000/v2/ >/dev/null
node "$repo_root/scripts/deployment/lifecycle/app.mjs" mirror
record_phase_timing registry_mirror "$registry_started"
database_image_name=$(rootless_podman inspect --format '{{.ImageName}}' codexia-db)
database_image_id=$(rootless_podman inspect --format '{{.Image}}' codexia-db)
database_repo_digests=$(rootless_podman image inspect --format '{{json .RepoDigests}}' "$database_image_name")
sshfs_image_id=$(rootless_podman image inspect --format '{{.Id}}' "$fixture_image")
registry_image_id=$(rootless_podman image inspect --format '{{.Id}}' "$registry_image_digest")
node - "$report" "$database_image_name" "$database_image_id" "$database_repo_digests" "$fixture_manifest" "$sshfs_image_id" "$registry_image_digest" "$registry_image_id" <<'IMAGE_INVENTORY'
const fs=require('node:fs');
const [p,dbName,dbId,dbDigests,manifestPath,sshfsId,registry,registryId]=process.argv.slice(2);
const r=JSON.parse(fs.readFileSync(p,'utf8')),m=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
r.infrastructureImages=[
  {role:'postgres',image:dbName,imageId:dbId,repoDigests:JSON.parse(dbDigests),sourceIdentity:'deploy/quadlet/codexia-db.container pinned upstream OCI reference'},
  {role:'backup-sshfs-server',image:m.image,imageId:sshfsId,sourceIdentity:{kind:'same-run prebuilt artifact',sourceSha:m.sourceSha,
    runId:m.runId,runAttempt:m.runAttempt,archiveSha256:m.archiveSha256,baseImage:m.baseImage,dockerfileSha256:m.dockerfileSha256,entrypointSha256:m.entrypointSha256}},
  {role:'disposable-registry',image:registry,imageId:registryId,sourceIdentity:'upstream OCI immutable digest'}
];r.updatedAt=new Date().toISOString();fs.writeFileSync(p,JSON.stringify(r,null,2)+'\n',{mode:0o600});

IMAGE_INVENTORY

prepare_app_update() {
  # When no compatible published release exists, create an independent, same-identity
  # test-only digest. This must not depend on the Better Auth lane's database.
  local from candidate tag digest_file digest
  from=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).candidates.head.image' "$evidence")
  candidate="$build_context/app-update"
  rootless mkdir -p "$candidate"
  cat > "$tmp/app-update.Dockerfile" <<'DOCKERFILE'
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
LABEL org.codexia.lifecycle-scenario="app-update"
DOCKERFILE
  sudo install -o codexia -g codexia -m 0644 "$tmp/app-update.Dockerfile" "$candidate/Dockerfile"
  tag="$fixture_image_repository:app-update-$source_sha"
  rootless_podman build --pull=never --build-arg "BASE_IMAGE=$from" -t "$tag" -f "$candidate/Dockerfile" "$candidate" >"$tmp/app-update-build.log" 2>&1
  digest_file="$candidate/digest"
  rootless_podman push --digestfile "$digest_file" "$tag" >"$tmp/app-update-push.log" 2>&1
  digest=$(rootless cat "$digest_file")
  rootless rm -f "$digest_file"
  node "$repo_root/scripts/deployment/lifecycle/app.mjs" record-auth app-update "$image_repository@$digest"
}
app_database_query() {
  rootless_podman exec -i codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"; exec psql -X -Aqt -v ON_ERROR_STOP=1 -U codexia_admin -d codexia'
}
# A disposable image whose packaged declarations add one table (and, when named, one in a second schema): the only identity
# field that differs is the schema fingerprint.
build_schema_candidate() {
  local scenario=$1 base_key=$2 base_image=$3 table=$4 history_table=${5:-} context tag digest_file digest recipe
  context="$build_context/$scenario"
  rootless mkdir -p "$context"
  cat > "$tmp/$scenario.mutate.mjs" <<'MUTATE'
import { appendFileSync, chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { packagedSchemaFingerprint } from '@codexia/persistence-postgres';
const [table, historyTable] = [process.argv[2], process.argv[3]];
if (!/^[a-z_]+$/u.test(table) || (historyTable !== undefined && !/^[a-z_]+$/u.test(historyTable))) throw new Error('Invalid probe table');
const directory = new URL('../schema/', import.meta.resolve('@codexia/persistence-postgres'));
appendFileSync(new URL('public.sql', directory), `\nCREATE TABLE ${table} (id uuid PRIMARY KEY, note text NOT NULL);\n`);
if (historyTable) appendFileSync(new URL('codexia_job_history.sql', directory), `\nCREATE TABLE ${historyTable} (id uuid PRIMARY KEY, note text NOT NULL);\n`);
const file = '/app/update-identity.json';
const identity = JSON.parse(readFileSync(file, 'utf8'));
identity.migrationFingerprint = await packagedSchemaFingerprint();
writeFileSync(file, JSON.stringify(identity) + '\n');
// Only the disposable fixture image is changed. The native pgschema binary still executes the real first schema;
// once it commits, SIGKILL terminates the non-PID1 pgschema launch process before the next schema can run.
if (process.env.CODEXIA_FIXTURE_KILL_AFTER_PUBLIC === '1') {
  const binary = new URL('../bin/pgschema', import.meta.resolve('@codexia/persistence-postgres'));
  renameSync(binary, new URL('../bin/pgschema.fixture-real', import.meta.resolve('@codexia/persistence-postgres')));
  writeFileSync(binary, [
    '#!/bin/sh',
    '"$0.fixture-real" "$@"',
    'status=$?',
    'if [ "$status" -eq 0 ] && [ "$1" = apply ]; then',
    '  case " $* " in',
    "    *\" --schema public \"*) echo \"FIXTURE_SIGKILL_AFTER_NATIVE_PUBLIC_APPLY\" >&2; sh -c 'kill -KILL \"$PPID\"' ;;",
    '  esac',
    'fi',
    'exit "$status"',
  ].join('\n') + '\n');
  chmodSync(binary, 0o755);
}
MUTATE
  {
    printf 'ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\n'
    printf 'USER root\nCOPY mutate.mjs /app/schema-mutate.mjs\n'
    printf 'RUN CODEXIA_FIXTURE_KILL_AFTER_PUBLIC=%s node /app/schema-mutate.mjs %s %s && rm /app/schema-mutate.mjs\n' "$([[ "$scenario" == schema-interrupted ]] && echo 1 || echo 0)" "$table" "$history_table"
    printf 'USER node\n'
    if [[ "$scenario" == schema-failed ]]; then printf 'ENTRYPOINT ["/bin/false"]\n'; fi
  } > "$tmp/$scenario.Dockerfile"
  sudo install -o codexia -g codexia -m 0644 "$tmp/$scenario.mutate.mjs" "$context/mutate.mjs"
  sudo install -o codexia -g codexia -m 0644 "$tmp/$scenario.Dockerfile" "$context/Dockerfile"
  tag="$fixture_image_repository:$scenario-$source_sha"
  rootless_podman build --no-cache --pull=never --build-arg "BASE_IMAGE=$base_image" \
    --label "org.codexia.lifecycle-scenario=$scenario" -t "$tag" -f "$context/Dockerfile" "$context" >"$tmp/$scenario-build.log" 2>&1 || {
      redact_log "$tmp/$scenario-build.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/$scenario-build-bounded.log"
      tail -n 40 "$RUNNER_TEMP/codexia-push-app-lifecycle/$scenario-build-bounded.log" >&2; return 1; }
  digest_file="$context/digest"
  rootless_podman push --digestfile "$digest_file" "$tag" >"$tmp/$scenario-push.log" 2>&1 || {
    redact_log "$tmp/$scenario-push.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/$scenario-push-bounded.log"
      tail -n 40 "$RUNNER_TEMP/codexia-push-app-lifecycle/$scenario-push-bounded.log" >&2; return 1; }
  digest=$(rootless cat "$digest_file")
  rootless rm -f "$digest_file"
  node "$repo_root/scripts/deployment/lifecycle/app.mjs" record-schema "$scenario" "$base_key" "$image_repository@$digest" >&2 || return 1
  printf '%s\n' "$image_repository@$digest"
}
# Native plans are saved on the host by the same protected operation Preflight uses; only the digest and bindings return.
plan_schema_change() {
  local candidate=$1 prior=$2
  rootless "$fixture_home/.local/bin/codexia-auth-runtime-bootstrap" plan-maintenance \
    "$fixture_home/.local/state/codexia-deploy/host.lock" "$candidate" "$prior" | tail -n 1
}
schema_change_vars() {
  local plan=$1 digest=${2:-}
  printf 'codexia_database_schema_change_approved: true\ncodexia_expected_schema_change: %s\n' \
    "$(jq -c --arg digest "$digest" '{planDigest: (if $digest == "" then .digest else $digest end), from: .from, target: .target, steps: .steps}' <<<"$plan")"
}
run_schema_change_lifecycle() {
  local base_key=$1 base_image=$2 update_image failed_image plan vars_file wrong_digest receipt_before
  local state_dir="$fixture_home/.local/state/codexia-deploy"
  set_state schema_change_update IN_PROGRESS
  update_image=$(build_schema_candidate schema-update "$base_key" "$base_image" lifecycle_schema_probe_a)
  [[ "$update_image" != "$base_image" ]]
  plan=$(plan_schema_change "$update_image" "$base_image")
  jq -e '.steps > 0 and (.digest|test("^sha256:[a-f0-9]{64}$"))' <<<"$plan" >/dev/null
  # Re-observing an unchanged change keeps the approved plan: the digest must not move with pgschema's timestamp.
  # Each planning run takes seconds, so the second plan is stamped later than the first.
  [[ "$(plan_schema_change "$update_image" "$base_image" | jq -r .digest)" == "$(jq -r .digest <<<"$plan")" ]]
  receipt_before=$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace')")
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_a') IS NULL")" == t ]]

  # 1. Without an approved plan a changed schema is never part of an image-only update.
  if run_deploy schema-update false '' deploy-schema-unapproved; then
    echo 'A schema change was deployed without an approved plan' >&2
    return 1
  fi
  grep -Fq 'database schema changed without an approved plan' "$tmp/deploy-schema-unapproved.log"
  [[ "$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace')")" == "$receipt_before" ]]
  rootless test ! -e "$state_dir/deploy-transaction.json"

  # 2. A plan that no longer matches its approved digest is refused before any change: the prior release is restored.
  wrong_digest="sha256:$(printf '%064d' 0)"
  vars_file="$tmp/schema-vars-wrong.yml"
  schema_change_vars "$plan" "$wrong_digest" > "$vars_file"
  if run_deploy schema-update false '' deploy-schema-wrong-digest "$vars_file"; then
    echo 'A schema plan with another digest was applied' >&2
    return 1
  fi
  grep -Fq 'Deployment transaction failed during approved schema maintenance' "$tmp/deploy-schema-wrong-digest.log"
  if rootless test -e "$state_dir/deploy-transaction.json"; then
    echo 'A refused plan left the deployment journal' >&2
    return 1
  fi
  [[ "$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace')")" == "$receipt_before" ]]
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_a') IS NULL")" == t ]]
  [[ "$(rootless_podman inspect --format '{{.State.Health.Status}} {{.ImageName}}' codexia-api)" == "healthy $base_image" ]]
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]

  # 3. The approved plan is applied after the pre-change backup with the writer stopped, then the candidate is published.
  vars_file="$tmp/schema-vars.yml"
  schema_change_vars "$plan" > "$vars_file"
  run_deploy schema-update false '' deploy-schema-approved "$vars_file"
  rootless test ! -e "$state_dir/deploy-transaction.json"
  [[ "$(rootless_podman inspect --format '{{.State.Health.Status}} {{.ImageName}}' codexia-api)" == "healthy $update_image" ]]
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_a') IS NOT NULL")" == t ]]
  [[ "$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace')")" == "codexia-schema:$(jq -r .target <<<"$plan")" ]]
  [[ "$(app_database_query <<<"SELECT value FROM codexia_lifecycle.sentinel WHERE id = 1")" == preserved ]]
  [[ "$(rootless jq -r .image "$state_dir/deployed-release.json")" == "$update_image" ]]
  grep -Fq 'LIFECYCLE_DEPLOY_TIMING stage=deploy-schema-approved phase=schema_maintenance' \
    "$RUNNER_TEMP/codexia-push-app-lifecycle/deploy-transaction-timings-bounded.log" || true
  set_state schema_change_update PASS 'unapproved and mismatching plans changed nothing; the approved native plan was applied after the backup and the candidate published'

  # 4. After the database changed, a failing candidate never brings the prior image back on it.
  set_state schema_change_failure_hold IN_PROGRESS
  failed_image=$(build_schema_candidate schema-failed schema-update "$update_image" lifecycle_schema_probe_b lifecycle_history_probe_b)
  plan=$(plan_schema_change "$failed_image" "$update_image")
  jq -e '.steps > 0' <<<"$plan" >/dev/null
  vars_file="$tmp/schema-vars-failed.yml"
  schema_change_vars "$plan" > "$vars_file"
  if run_deploy schema-failed false '' deploy-schema-failed-candidate "$vars_file"; then
    echo 'A failing candidate with a schema change unexpectedly deployed' >&2
    return 1
  fi
  grep -Eq 'Deployment transaction failed during candidate API (startup|readiness)' "$tmp/deploy-schema-failed-candidate.log"
  [[ "$(rootless jq -r '.phase' "$state_dir/deploy-transaction.json")" == pending ]]
  [[ "$(rootless jq -r '.schemaChange.planDigest' "$state_dir/deploy-transaction.json")" == "$(jq -r .digest <<<"$plan")" ]]
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == closed ]]
  if rootless_systemctl is-active --quiet codexia-api.service; then
    echo 'The API is still active after the schema change failed' >&2
    return 1
  fi
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_b') IS NOT NULL")" == t ]]
  [[ "$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace')")" == "codexia-schema:$(jq -r .target <<<"$plan")" ]]
  # The next canonical invocation must refuse to restart the prior image on the changed database.
  if run_deploy schema-update false '' deploy-schema-hold-recover; then
    echo 'Recovery restarted the prior image on a changed database' >&2
    return 1
  fi
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == closed ]]
  if rootless_systemctl is-active --quiet codexia-api.service; then
    echo 'The prior API was restarted on a changed database' >&2
    return 1
  fi
  rootless test -e "$state_dir/deploy-transaction.json"
  set_state schema_change_failure_hold PASS 'the failed candidate left publication closed, the API stopped and the journal retained; the prior image was not restarted on the changed database'

  # 5. An interruption between two schema applies leaves the first schema at the target and the second at the prior release,
  # with the release receipt already removed (it goes before the first DDL). The regular path plans only the residual diff, needs a new approval
  # and converges; the original approval and the prior image on the partial database are both refused.
  set_state schema_change_held_resume IN_PROGRESS
  local resumed_image residual stale_plan held_vars backup_run journal_from
  journal_from=$(rootless jq -r '.schemaChange.from' "$state_dir/deploy-transaction.json")
  backup_run=$(rootless jq -r '.backupRunId' "$state_dir/deploy-transaction.json")
  stale_plan=$plan
  app_database_query <<SQL
SET ROLE codexia_owner;
DROP TABLE public.lifecycle_schema_probe_b;
COMMENT ON SCHEMA public IS NULL;
SQL
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_b') IS NULL AND to_regclass('codexia_job_history.lifecycle_history_probe_b') IS NOT NULL")" == t ]]
  resumed_image=$(build_schema_candidate schema-resumed schema-update "$update_image" lifecycle_schema_probe_b lifecycle_history_probe_b)
  residual=$(plan_schema_change "$resumed_image" "$update_image")
  jq -e --arg from "$journal_from" '.steps > 0 and .from == $from' <<<"$residual" >/dev/null
  [[ "$(jq -r .digest <<<"$residual")" != "$(jq -r .digest <<<"$stale_plan")" ]]
  held_vars="$tmp/schema-vars-held.yml"
  {
    schema_change_vars "$residual"
    printf 'codexia_expected_held_schema_change: {from: "%s", target: "%s", prior: "%s", backupRunId: "%s"}\n' \
      "$journal_from" "$(jq -r .target <<<"$residual")" "$update_image" "$backup_run"
  } > "$held_vars"
  # The approval of the original plan does not carry over to the residual change.
  {
    schema_change_vars "$stale_plan"
    printf 'codexia_expected_held_schema_change: {from: "%s", target: "%s", prior: "%s", backupRunId: "%s"}\n' \
      "$journal_from" "$(jq -r .target <<<"$residual")" "$update_image" "$backup_run"
  } > "$tmp/schema-vars-held-stale.yml"
  if run_deploy schema-resumed false '' deploy-schema-held-stale "$tmp/schema-vars-held-stale.yml"; then
    echo 'The approval of the original plan resumed a different residual change' >&2
    return 1
  fi
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == closed ]]
  rootless test -e "$state_dir/deploy-transaction.json"
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_b') IS NULL")" == t ]]
  # A crash after the temporary write but before rename must not permanently block the held retry.
  rootless test ! -e "$state_dir/deploy-transaction.json.tmp"
  rootless test ! -e "$state_dir/deployed-release.json.tmp"
  rootless touch "$state_dir/deploy-transaction.json.tmp" "$state_dir/deployed-release.json.tmp"
  # The same journal, backup run and prior release resume with the re-planned and re-approved residual change.
  run_deploy schema-resumed false '' deploy-schema-held-resumed "$held_vars"
  rootless test ! -e "$state_dir/deploy-transaction.json"
  rootless test ! -e "$state_dir/deploy-transaction.json.tmp"
  rootless test ! -e "$state_dir/deployed-release.json.tmp"
  [[ "$(rootless_podman inspect --format '{{.State.Health.Status}} {{.ImageName}}' codexia-api)" == "healthy $resumed_image" ]]
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_b') IS NOT NULL AND to_regclass('codexia_job_history.lifecycle_history_probe_b') IS NOT NULL")" == t ]]
  [[ "$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace')")" == "codexia-schema:$(jq -r .target <<<"$residual")" ]]
  [[ "$(app_database_query <<<"SELECT value FROM codexia_lifecycle.sentinel WHERE id = 1")" == preserved ]]
  [[ "$(rootless jq -r .image "$state_dir/deployed-release.json")" == "$resumed_image" ]]
  # 6. Terminate the OCI native-apply subprocess with SIGKILL after pgschema commits public,
  # but before it starts the second schema. No synthetic SQL/drop/comment manipulation creates this state.
  local killed_image killed_plan killed_residual killed_vars killed_journal_from killed_backup_run
  killed_image=$(build_schema_candidate schema-interrupted schema-resumed "$resumed_image" lifecycle_schema_probe_c lifecycle_history_probe_c)
  killed_plan=$(plan_schema_change "$killed_image" "$resumed_image")
  jq -e '.steps >= 2' <<<"$killed_plan" >/dev/null
  killed_vars="$tmp/schema-vars-interrupted.yml"
  schema_change_vars "$killed_plan" > "$killed_vars"
  if run_deploy schema-interrupted false '' deploy-schema-real-sigkill "$killed_vars"; then
    echo 'SIGKILL test unexpectedly completed the schema transaction' >&2
    return 1
  fi
  grep -Fq 'Deployment transaction failed during approved schema maintenance' "$tmp/deploy-schema-real-sigkill.log"
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_c') IS NOT NULL")" == t ]]
  [[ "$(app_database_query <<<"SELECT to_regclass('codexia_job_history.lifecycle_history_probe_c') IS NULL")" == t ]]
  [[ "$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace') IS NULL")" == t ]]
  [[ "$(rootless jq -r .phase "$state_dir/deploy-transaction.json")" == pending ]]
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == closed ]]
  if rootless_systemctl is-active --quiet codexia-api.service; then
    echo 'SIGKILL left a running writer on a partially applied schema' >&2
    return 1
  fi

  # A stale approval must not repair or publish a partially applied database.
  killed_journal_from=$(rootless jq -r '.schemaChange.from' "$state_dir/deploy-transaction.json")
  killed_backup_run=$(rootless jq -r .backupRunId "$state_dir/deploy-transaction.json")
  killed_residual=$(plan_schema_change "$killed_image" "$resumed_image")
  jq -e --arg from "$killed_journal_from" '.steps > 0 and .from == $from' <<<"$killed_residual" >/dev/null
  [[ "$(jq -r .digest <<<"$killed_residual")" != "$(jq -r .digest <<<"$killed_plan")" ]]
  {
    schema_change_vars "$killed_plan"
    printf 'codexia_expected_held_schema_change: {from: "%s", target: "%s", prior: "%s", backupRunId: "%s"}\n' \
      "$killed_journal_from" "$(jq -r .target <<<"$killed_residual")" "$resumed_image" "$killed_backup_run"
  } > "$tmp/schema-vars-interrupted-stale.yml"
  if run_deploy schema-interrupted false '' deploy-schema-interrupted-stale "$tmp/schema-vars-interrupted-stale.yml"; then
    echo 'An interrupted schema update resumed under stale approval' >&2
    return 1
  fi
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == closed ]]
  rootless test -e "$state_dir/deploy-transaction.json"
  [[ "$(app_database_query <<<"SELECT to_regclass('codexia_job_history.lifecycle_history_probe_c') IS NULL")" == t ]]

  {
    schema_change_vars "$killed_residual"
    printf 'codexia_expected_held_schema_change: {from: "%s", target: "%s", prior: "%s", backupRunId: "%s"}\n' \
      "$killed_journal_from" "$(jq -r .target <<<"$killed_residual")" "$resumed_image" "$killed_backup_run"
  } > "$tmp/schema-vars-interrupted-resume.yml"
  run_deploy schema-interrupted false '' deploy-schema-interrupted-resumed "$tmp/schema-vars-interrupted-resume.yml"
  rootless test ! -e "$state_dir/deploy-transaction.json"
  [[ "$(rootless_podman inspect --format '{{.State.Health.Status}} {{.ImageName}}' codexia-api)" == "healthy $killed_image" ]]
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]
  [[ "$(app_database_query <<<"SELECT to_regclass('public.lifecycle_schema_probe_c') IS NOT NULL AND to_regclass('codexia_job_history.lifecycle_history_probe_c') IS NOT NULL")" == t ]]
  [[ "$(app_database_query <<<"SELECT obj_description('public'::regnamespace, 'pg_namespace')")" == "codexia-schema:$(jq -r .target <<<"$killed_residual")" ]]
  [[ "$(app_database_query <<<"SELECT value FROM codexia_lifecycle.sentinel WHERE id = 1")" == preserved ]]
  set_state schema_change_held_resume PASS 'a partial native apply was SIGKILLed and left the real journal/backup, stale resumption refused, and reapproved residual native apply safely published'
}
seed_database_sentinel() {
  rootless_podman exec -i codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"; exec psql -X -q -v ON_ERROR_STOP=1 -U codexia_admin -d codexia' <<'SENTINEL_SQL'
-- Outside every pgschema-managed schema, so the restored catalog still proves zero declarative drift.
CREATE SCHEMA codexia_lifecycle;
CREATE TABLE codexia_lifecycle.sentinel(id integer PRIMARY KEY, value text NOT NULL);
INSERT INTO codexia_lifecycle.sentinel VALUES (1, 'preserved');
SENTINEL_SQL
}
run_application_lifecycle() {
  # Prefetch immutable S3 prerequisites while actual deployment and backup run.
  # No fixture secrets or state are shared; the parent joins before S3 transfer.
  local s3_prepare_started s3_wait_started
  s3_prepare_started=$(monotonic_ms)
  timeout 180s bash "$repo_root/deploy/backup/s3-fixture.sh" --prepare-transfer "$tmp/s3-prepared" >"$tmp/s3-prepare.log" 2>&1 &
  s3_prepare_pid=$!
  local initial_key update_key update_image approved_prior prior_vars failed_image backup_validation backup_checksum
  local -a backup_artifacts=()
  if [[ "$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).transition.kind' "$evidence")" == test-only-digest ]]; then
    prepare_app_update
  fi
  read -r initial_key update_key update_image approved_prior < <(node - "$evidence" <<'TRANSITION'
const fs = require('node:fs');
const { transition, candidates } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { from, to } = transition;
if (candidates[from].image === candidates[to].image) throw new Error('The update requires two distinct OCI digests');
console.log(from, to, candidates[to].image, candidates[from].image);
TRANSITION
  )
  [[ "$initial_key:$update_key" == prior:head || "$initial_key:$update_key" == head:app-update ]]
# Exercise only the canonical production transaction code, with its separate
# verification evidence instead of the production admission certificate.
set_state first_activation IN_PROGRESS
run_deploy "$initial_key" true
observe_runtime first-activation "$initial_key"
mapfile -t backup_artifacts < <(rootless find "$fixture_home/.local/state/codexia-backup-mount" -mindepth 1 -maxdepth 1 -type d -name 'codexia-*' -print)
[[ "${#backup_artifacts[@]}" == 0 ]]
rootless test ! -e "$fixture_home/.config/codexia-backup/executor.env"
test "$(rootless_systemctl show codexia-backup-executor.service --property=ActiveState --value)" = inactive
test "$(rootless_systemctl show codexia-backup-executor.service --property=UnitFileState --value)" = disabled
set_state first_activation PASS 'fresh schema and API readiness verified without backup inputs, artifacts or prior writer'

# Exercise real link drift without replacing the writer or release record.
link="$fixture_home/.config/containers/systemd/default.target.wants/codexia-api.service"
[[ "$(rootless readlink -- "$link")" == ../codexia-api.service ]]
before_repair="$(rootless_podman inspect --format '{{.Id}} {{.State.StartedAt}}' codexia-api)"
before_release="$(rootless sha256sum "$fixture_home/.local/state/codexia-deploy/deployed-release.json" "$fixture_home/.config/containers/systemd/codexia-api.container")"
[[ "$approved_prior" != "$update_image" ]]
prior_vars="$tmp/approved-prior.yml"
printf 'codexia_expected_prior_image: "%s"\n' "$update_image" > "$prior_vars"
if run_deploy "$initial_key" false '' deploy-stale-prior "$prior_vars"; then
  echo 'Deployment accepted a prior image that the writer is not running' >&2
  return 1
fi
grep -Fq 'The running API is not the release that the approved deployment plan observed.' "$tmp/deploy-stale-prior.log"
[[ "$(rootless readlink -- "$link")" == ../codexia-api.service ]]
[[ "$(rootless_podman inspect --format '{{.Id}} {{.State.StartedAt}}' codexia-api)" == "$before_repair" ]]
[[ "$(rootless sha256sum "$fixture_home/.local/state/codexia-deploy/deployed-release.json" "$fixture_home/.config/containers/systemd/codexia-api.container")" == "$before_release" ]]
rootless test ! -e "$fixture_home/.local/state/codexia-deploy/deploy-transaction.json"
[[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]

printf 'codexia_expected_prior_image: "%s"\n' "$approved_prior" > "$prior_vars"
rootless rm -- "$link"
run_deploy "$initial_key" false '' deploy-repair-link "$prior_vars"
[[ "$(rootless readlink -- "$link")" == ../codexia-api.service ]]
[[ "$(rootless_podman inspect --format '{{.Id}} {{.State.StartedAt}}' codexia-api)" == "$before_repair" ]]
[[ "$(rootless sha256sum "$fixture_home/.local/state/codexia-deploy/deployed-release.json" "$fixture_home/.config/containers/systemd/codexia-api.container")" == "$before_release" ]]
run_deploy "$initial_key" false '' deploy-same-digest "$prior_vars"
[[ "$(rootless readlink -- "$link")" == ../codexia-api.service ]]
[[ "$(rootless_podman inspect --format '{{.Id}} {{.State.StartedAt}}' codexia-api)" == "$before_repair" ]]
[[ "$(rootless sha256sum "$fixture_home/.local/state/codexia-deploy/deployed-release.json" "$fixture_home/.config/containers/systemd/codexia-api.container")" == "$before_release" ]]
for stage in deploy-repair-link deploy-same-digest; do
  for phase in lock_acquire locked_admission reapply; do
    grep -Fq "stage=$stage phase=$phase duration_ms=" "$RUNNER_TEMP/codexia-push-app-lifecycle/deploy-transaction-timings-bounded.log"
  done
done

observe_runtime same-digest-reapply "$initial_key"
set_state same_digest_reapply PASS 'same immutable digest remained healthy with stable Quadlet and release record'

seed_database_sentinel
if run_deploy "$update_key" false '' deploy-executor-missing; then
  echo 'An update reached candidate activation without protected backup settings' >&2
  return 1
fi
grep -Fq 'Deployment transaction failed during off-VM backup admission' "$tmp/deploy-executor-missing.log"
observe_runtime missing-executor "$initial_key"
verify_private_backup_socket
observe_runtime private-backup-socket-restart "$initial_key"
if [[ "${CODEXIA_BENCHMARK_BACKUP_RUNTIME:-false}" == true ]]; then
  local benchmark_started benchmark_helper
  benchmark_started=$(monotonic_ms)
  benchmark_helper="$(rootless mktemp "$fixture_home/.local/state/backup-extractor.XXXXXXXX")"
  rootless tee "$benchmark_helper" < "$repo_root/deploy/ansible/backup-extract-runtime.sh" >/dev/null
  rootless python3 - "$benchmark_helper" < "$repo_root/deploy/ansible/benchmark-backup-extraction.py" |
    tee "$RUNNER_TEMP/codexia-push-app-lifecycle/backup-extraction-bounded.log"
  rootless rm -- "$benchmark_helper"
  extraction_benchmark_ms=$(( $(monotonic_ms) - benchmark_started ))
  record_phase_timing backup_extraction_comparison "$benchmark_started"
fi
if run_deploy "$update_key" false '' deploy-console-unconfigured; then
  echo 'An update reached candidate activation before Console backup configuration' >&2
  return 1
fi
grep -Fq 'Deployment transaction failed during off-VM backup admission' "$tmp/deploy-console-unconfigured.log"
observe_runtime console-unconfigured "$initial_key"
rootless test ! -e "$fixture_home/.local/state/codexia-deploy/deploy-transaction.json"
mapfile -t backup_artifacts < <(rootless find "$fixture_home/.local/state/codexia-backup-mount" -mindepth 1 -maxdepth 1 -type d -name 'codexia-*' -print)
[[ "${#backup_artifacts[@]}" == 0 ]]
activate_fixture_backup_destination
run_deploy "$update_key" false
observe_runtime compatible-update "$update_key"
[[ "$(rootless readlink -e "$fixture_home/.local/share/codexia-backup/current")" == "$fixture_home/.local/share/codexia-backup/releases/${update_image##*:}" ]]
rootless_systemctl is-active --quiet codexia-backup-executor.service
set_state compatible_update PASS "$initial_key to $update_key activated the verified digest as the sole healthy API writer"

mapfile -t backup_artifacts < <(rootless find "$fixture_home/.local/state/codexia-backup-mount" -mindepth 1 -maxdepth 1 -type d -name 'codexia-*' -print)
[[ "${#backup_artifacts[@]}" == 1 ]]
admitted_run="$(rootless jq -er '.backupRunId' "$fixture_home/.local/state/codexia-deploy/deployed-release.json")"
[[ "$(backup_fixture_query -c "SELECT state || ':' || (evidence->>'offVmMethod') || ':' || (evidence->>'s3Status')
  FROM codexia_backup.runs WHERE id = '$admitted_run' AND revision = 1 AND kind = 'deploy'")" == FAILED:independent_mount:failed ]]
backup_validation=$(rootless "$fixture_home/.local/bin/codexia-backup" validate-artifact "${backup_artifacts[0]}")
backup_checksum=$(rootless sha256sum "${backup_artifacts[0]}/SHA256SUMS" | cut -d' ' -f1)
node - "$report" "${backup_artifacts[0]}" "$backup_validation" "$backup_checksum" <<'BACKUP_EVIDENCE'
const fs=require('node:fs');const [path,artifact,validation,checksum]=process.argv.slice(2);const r=JSON.parse(fs.readFileSync(path,'utf8'));r.backupEvidence={filesystem:'sshfs',remoteAlias:'codexia-backup-fixture',artifactPath:artifact,validatedBy:'deploy/backup/backup.sh validate-artifact',validation:validation.slice(0,300),sha256SumsFile:checksum,physicalIndependence:'NOT_PROVEN_BY_CI_FIXTURE'};r.states.backup_remote_filesystem={status:'PASS',detail:'canonical deploy transaction created and validated encrypted backup on isolated SSHFS server'};r.updatedAt=new Date().toISOString();fs.writeFileSync(path,JSON.stringify(r,null,2)+'\n',{mode:0o600});
BACKUP_EVIDENCE

set_state backup_host_lifecycle IN_PROGRESS
verify_backup_host_lifecycle "$update_key" "$initial_key"
set_state backup_host_lifecycle PASS 'host lock, interrupted backup recovery and required off-VM failure verified'
s3_wait_started=$(monotonic_ms)
if ! wait "$s3_prepare_pid"; then
  s3_prepare_pid=''
  redact_log "$tmp/s3-prepare.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/s3-prepare-bounded.log"
  echo 'S3 fixture preparation failed' >&2
  exit 1
fi
s3_prepare_pid=''
record_phase_timing s3_prepare_elapsed "$s3_prepare_started"
record_phase_timing s3_prepare_join_wait "$s3_wait_started"
set_state s3_restore_lifecycle IN_PROGRESS
verify_s3_restore_lifecycle "$initial_key" "${backup_artifacts[0]}"
set_state s3_restore_lifecycle PASS 'deployment-generated ciphertext transferred and isolated database/API restored'

# Deliberately alter only a disposable image entrypoint to exercise real rollback.
failed_context="$build_context/failed"
rootless mkdir -p "$failed_context"
cat > "$tmp/failed.Dockerfile" <<'DOCKERFILE'
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ENTRYPOINT ["/bin/false"]
DOCKERFILE
sudo install -o codexia -g codexia -m 0644 "$tmp/failed.Dockerfile" "$failed_context/Dockerfile"
rootless_podman build --build-arg "BASE_IMAGE=$update_image" -t codexia-backend-lifecycle-fail -f "$failed_context/Dockerfile" "$failed_context" >/dev/null
failed_tag="$fixture_image_repository:lifecycle-failed-$source_sha"
rootless_podman tag codexia-backend-lifecycle-fail "$failed_tag"
failed_digest_file="$fixture_home/.local/state/codexia-lifecycle-build/failed.digest"
rootless_podman push --digestfile "$failed_digest_file" "$failed_tag" >/dev/null
failed_digest=$(sudo -u codexia cat "$failed_digest_file")
rootless rm -f "$failed_digest_file"
failed_image="$image_repository@$failed_digest"
node "$repo_root/scripts/deployment/lifecycle/app.mjs" record-failed "$failed_image"
before_failure=$(rootless sha256sum "$fixture_home/.local/state/codexia-deploy/deployed-release.json" | cut -d' ' -f1)
if run_deploy failed false '' deploy-failed-candidate; then
  echo 'Deliberately failing candidate unexpectedly deployed' >&2
  exit 1
fi
if ! grep -Eq 'Deployment transaction failed during candidate API (startup|readiness)' "$tmp/deploy-failed-candidate.log"; then
  echo 'Deliberately failing candidate did not reach API startup or readiness' >&2
  exit 1
fi
rootless test ! -e "$fixture_home/.local/state/codexia-deploy/deploy-transaction.json"
observe_runtime failed-candidate-rollback "$update_key"
[[ "$(rootless sha256sum "$fixture_home/.local/state/codexia-deploy/deployed-release.json" | cut -d' ' -f1)" == "$before_failure" ]]
set_state failed_candidate_rollback PASS 'candidate start failure restored the previous digest and release record'

# Kill the transaction shell only after the durable pending intent is observable.
fault_dir="$fixture_home/.local/state/codexia-deploy/fault-bin"
rootless mkdir -p "$fault_dir"
cat > "$tmp/fault-systemctl" <<'FAULT_SYSTEMCTL'
#!/bin/bash
/usr/bin/systemctl "$@"
status=$?
if [[ "${1:-}" == --user && "${2:-}" == stop && -f /home/codexia/.local/state/codexia-deploy/deploy-transaction.json ]] && \
   grep -q '"phase":"pending"' /home/codexia/.local/state/codexia-deploy/deploy-transaction.json; then
  kill -KILL "$PPID"
fi
exit "$status"
FAULT_SYSTEMCTL
sudo install -o codexia -g codexia -m 0755 "$tmp/fault-systemctl" "$fault_dir/systemctl"
if run_deploy "$initial_key" false "$fault_dir"; then echo 'Injected controller interruption unexpectedly returned success' >&2; exit 1; fi
rootless grep -q '"phase":"pending"' "$fixture_home/.local/state/codexia-deploy/deploy-transaction.json"
run_deploy "$update_key" false
observe_runtime interrupted-recovery "$update_key"
rootless test ! -e "$fixture_home/.local/state/codexia-deploy/deploy-transaction.json"
set_state durable_interruption_recovery PASS 'the next canonical invocation recovered and cleared the durable pending transaction'
set_state database_volume_writer_quadlet_release_continuity PASS 'database sentinel, volume IDs, sole writer, Quadlet and release record were observed after transitions'
run_schema_change_lifecycle "$update_key" "$update_image"
}
source "$repo_root/deploy/ansible/test-push-backup-host-lifecycle.sh"
extraction_benchmark_ms=0
scenario_started=$(monotonic_ms)
case "${CODEXIA_LIFECYCLE_SCENARIO:?}" in
  app)
    # The standalone API requires the same approved Better Auth bootstrap as the auth lane.
    source "$repo_root/deploy/ansible/test-push-auth-lifecycle.sh"
    run_better_auth_lifecycle app
    ;;
  auth)
    source "$repo_root/deploy/ansible/test-push-auth-lifecycle.sh"
    run_better_auth_lifecycle
    ;;
  *)
    echo "Unknown lifecycle scenario" >&2
    exit 1
    ;;
esac
record_phase_timing "${CODEXIA_LIFECYCLE_SCENARIO}_transitions" "$((scenario_started + extraction_benchmark_ms))"
node - "$report" <<'REPORT_COMPLETE'
const fs=require('node:fs');const p=process.argv[2],r=JSON.parse(fs.readFileSync(p,'utf8'));r.status='PASS';r.updatedAt=new Date().toISOString();fs.writeFileSync(p,JSON.stringify(r,null,2)+'\n',{mode:0o600});
REPORT_COMPLETE
