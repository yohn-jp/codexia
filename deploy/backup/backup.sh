#!/usr/bin/env bash
# Offline encrypted backup, isolated restore verification, and the separately approved restore into the production
# database. Only `restore` writes to the codexia database.
set -euo pipefail
umask 077
# The reviewed database Quadlet is the only PostgreSQL image pin. It is resolved only where an isolated restore starts
# PostgreSQL: a repository checkout reads its own copy; the installed helper reads the identical Quadlet that
# base-runtime admission installed for this identity. Missing, duplicate or non-pinned declarations fail closed.
resolve_pg_image(){
  local quadlet images
  quadlet="$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/../quadlet/codexia-db.container"
  [[ -f "$quadlet" ]] || quadlet="${XDG_CONFIG_HOME:-$HOME/.config}/containers/systemd/codexia-db.container"
  mapfile -t images < <(sed -n 's/^Image=//p' "$quadlet" 2>/dev/null)
  [[ ${#images[@]} -eq 1 && "${images[0]}" =~ ^docker\.io/library/postgres:18\.[0-9]+-bookworm@sha256:[a-f0-9]{64}$ ]] || die 'Cannot resolve the single pinned PostgreSQL image from the database Quadlet'
  PG_IMAGE="${images[0]}"
}
die(){ printf '%s\n' "$*" >&2; exit 1; }
require_commands(){
  local cmd
  for cmd do command -v "$cmd" >/dev/null || die "Missing dependency: $cmd"; done
}
require_commands sha256sum findmnt getent ip
operation="${1:-}"
verify_lock_descriptor(){
  local lock_file="$1" lock_fd="$2" fd_identity lock_identity
  [[ "$lock_file" == /* && -f "$lock_file" && ! -L "$lock_file" ]] || die 'Deployment lock must be an existing absolute regular file'
  [[ "$lock_fd" =~ ^[0-9]+$ && "$lock_fd" -ge 3 && -e "/proc/self/fd/$lock_fd" ]] || die 'Deployment lock descriptor was not inherited'
  fd_identity="$(stat -Lc '%d:%i' -- "/proc/self/fd/$lock_fd" 2>/dev/null || true)"
  lock_identity="$(stat -Lc '%d:%i' -- "$lock_file" 2>/dev/null || true)"
  [[ -n "$fd_identity" && "$fd_identity" == "$lock_identity" ]] || die 'Inherited descriptor does not identify the declared deployment lock'
  flock --exclusive --nonblock "$lock_fd" || die 'Inherited descriptor does not own the maintenance lock'
}
backup_directory(){
  local access="${2:-write}"
  [[ "$1" == /* && -d "$1" && ! -L "$1" ]] || die 'Use an existing absolute backup directory without symlinks'
  case "$access" in
    write) [[ -w "$1" ]] || die 'Backup destination is not writable';;
    read) [[ -r "$1" && -x "$1" ]] || die 'Backup artifact directory is not readable';;
    *) die 'Unknown backup directory access mode';;
  esac
  local fstype mount_source remote_host local_addresses remote_addresses address
  fstype="$(findmnt -T "$1" -n -o FSTYPE)"
  case "$fstype" in nfs|nfs4|cifs|fuse.sshfs|sshfs) ;; *) return 0;; esac
  mount_source="$(findmnt -T "$1" -n -o SOURCE)"
  case "$fstype" in
    nfs|nfs4)
      if [[ "$mount_source" == \[*\]:* ]]; then remote_host="${mount_source#\[}"; remote_host="${remote_host%%]*}";
      else remote_host="${mount_source%%:*}"; fi
      ;;
    cifs)
      remote_host="${mount_source#//}"
      if [[ "$remote_host" == \[*\]* ]]; then remote_host="${remote_host#\[}"; remote_host="${remote_host%%]*}";
      else remote_host="${remote_host%%/*}"; fi
      ;;
    fuse.sshfs|sshfs)
      if [[ "$mount_source" =~ ^([^@/:]+@)?\[([^][]+)\]: ]]; then
        remote_host="${BASH_REMATCH[2]}"
      else
        remote_host="${mount_source%%:*}"
        remote_host="${remote_host##*@}"
      fi
      ;;
  esac
  [[ -n "$remote_host" ]] || die 'Cannot verify that the backup destination is off-VM'
  case "${remote_host,,}" in localhost|localhost.*|127.*|::1|0.0.0.0) die 'Backup destination is mounted from this VM';; esac
  local_addresses="$(ip -o address show | awk '{sub(/\/.*/, "", $4); print $4}' | sort -u)"
  remote_addresses="$(getent ahosts "$remote_host" | awk '{print $1}' | sort -u || true)"
  [[ -n "$remote_addresses" ]] || die 'Cannot verify the backup destination host address'
  while IFS= read -r address; do
    [[ -n "$address" ]] || continue
    # getent may return an IPv4-mapped IPv6 address. Compare its IPv4 form.
    case "${address,,}" in ::ffff:*.*) address="${address##*:}";; esac
    case "${address,,}" in 127.*|::1|0.0.0.0|::) die 'Backup destination resolves to this VM';; esac
    if grep -Fxq "$address" <<< "$local_addresses"; then die 'Backup destination resolves to this VM'; fi
  done <<< "$remote_addresses"
}
# Identify the exact ciphertext set without interpreting filenames from the manifest.
validate_artifact(){
  local dir="$1" file
  backup_directory "$dir" read
  for file in database.dump.age manifest.age SHA256SUMS; do
    [[ -f "$dir/$file" && ! -L "$dir/$file" ]] || die 'Backup artifact contains a missing or unsafe file'
  done
  (cd "$dir" && sha256sum database.dump.age manifest.age | cmp - SHA256SUMS) || die 'Backup ciphertext checksum mismatch'
  sha256sum "$dir/SHA256SUMS" | cut -d' ' -f1
}
case "$operation" in
  validate-artifact)
    [[ $# == 2 ]] || die 'Usage: validate-artifact /absolute/backup'
    validate_artifact "$2"
    exit 0
    ;;
  validate-independent-artifact)
    [[ $# == 3 && "$2" == /* && -d "$2" && ! -L "$2" && "${3%/*}" == "$2" ]] ||
      die 'Use an artifact on the protected independent mount'
    mount_id="$(findmnt -M "$2" -n -o ID)" || die 'The approved independent mount is absent'
    [[ "$mount_id" =~ ^[0-9]+$ && "$(findmnt -T "$3" -n -o ID)" == "$mount_id" ]] ||
      die 'The artifact is not on the approved independent mount'
    case "$(findmnt -M "$2" -n -o FSTYPE)" in
      nfs|nfs4|cifs|fuse.sshfs|sshfs) ;;
      *) die 'The approved independent destination is not a remote filesystem';;
    esac
    digest="$(validate_artifact "$3")"
    [[ "$(findmnt -M "$2" -n -o ID)" == "$mount_id" && "$(findmnt -T "$3" -n -o ID)" == "$mount_id" ]] ||
      die 'The independent mount changed during verification'
    printf '%s\n' "$digest"
    exit 0
    ;;
  validate-destination)
    [[ $# == 2 ]] || die 'Usage: validate-destination /absolute/backup/directory'
    backup_directory "$2"
    printf '%s\n' 'Backup destination preflight passed'
    exit 0
    ;;
esac

readonly STATE_DIR="${CODEXIA_PUSH_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/codexia-deploy}"
lock_file="$STATE_DIR/host.lock"
case "$operation" in
  restic-init-locked|restic-check-locked|restic-probe-locked|restic-snapshots-locked|restic-verify-run)
    require_commands flock sync stat
    ;;
  *) require_commands podman flock sync stat;;
esac
case "$operation" in
  restic-*) require_commands restic jq;;
  *) require_commands age;;
esac
case "$operation" in
  fingerprint-restored-target)
    [[ $# == 5 && "$2" == --lock-file && "$3" == "$lock_file" && "$4" == --lock-fd ]] ||
      die 'Restored target fingerprint requires the inherited canonical host lock'
    verify_lock_descriptor "$3" "$5"
    ;;
  restic-init-locked|restic-check-locked|restic-probe-locked|restic-snapshots-locked)
    [[ $# == 7 && "$2" =~ ^[1-9][0-9]*$ && "$3" == --approved &&
       "$4" == --lock-file && "$5" == "$lock_file" && "$6" == --lock-fd ]] ||
      die 'Restic repository operation requires the approved revision and canonical host lock'
    verify_lock_descriptor "$5" "$7"
    ;;
  restic-backup-locked)
    [[ $# == 8 && "$2" =~ ^[1-9][0-9]*$ &&
       "$3" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
       "$4" == --approved && "$5" == --lock-file && "$6" == "$lock_file" && "$7" == --lock-fd ]] ||
      die 'Restic backup requires the approved revision, run ID and canonical host lock'
    verify_lock_descriptor "$6" "$8"
    ;;
  restic-verify-run)
    [[ $# == 3 && "$2" =~ ^[1-9][0-9]*$ && "$3" =~ ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$ ]] ||
      die 'Restic recovery requires a revision and run ID'
    ;;
  backup-locked)
    [[ ( $# == 8 || ( $# == 10 && "${9}" == --artifact-id &&
      "${10}" =~ ^codexia-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ) ) &&
      "${4:-}" == --approved && "${5:-}" == --lock-file && "${6:-}" == "$lock_file" && "${7:-}" == --lock-fd ]] ||
      die 'Push backup requires explicit approval and the canonical host lock'
    verify_lock_descriptor "$6" "$8"
    ;;
  drill|restic-drill|restore)
    mkdir -p "$STATE_DIR"
    exec 9>"$lock_file"
    flock --exclusive --nonblock 9 || die 'Backup or deployment already running'
    ;;
  *) die 'Unsupported backup operation';;
esac

# Better Auth's verification value can also contain unrelated, non-JSON state.
# Classify only JSON objects by their type; SQL NULL and missing types are not credentials.
readonly AUTHORIZATION_CODE_PREDICATE="CASE WHEN value IS JSON OBJECT THEN (value::json ->> 'type') IS NOT DISTINCT FROM 'authorization_code' ELSE false END"

# Canonical fingerprint: PostgreSQL is the sole authority, so every application schema and the backup journal are
# covered. The executor heartbeat time is left out because it keeps changing while the service runs.
# manifest_format=codexia-backup/v3 reproduces the recorded range of v3 restore points, which predates the journal.
# With retained_only=1 the rows a restore revokes are left out; every other row stays covered.
db_fingerprint(){
  local row_filter="''"
  local schema_filter="n.nspname IN ('public','codexia_auth','codexia_job_history','codexia_activity','codexia_speaker_state'" password
  local -a query
  [[ "${manifest_format:-}" == codexia-backup/v3 ]] || schema_filter+=",'codexia_backup'"
  schema_filter+=')'
  if (( $# == 0 )); then
    password="$(podman secret inspect --showsecret --format '{{.SecretData}}' codexia-postgres-admin-password)" ||
      die 'Unable to read PostgreSQL administrator Secret'
    [[ "$password" =~ ^[a-fA-F0-9]{64}$ ]] || die 'Invalid PostgreSQL administrator Secret'
    local -x PGPASSWORD="$password"
    query=(psql -X -qAtw -v ON_ERROR_STOP=1 \
      -h "$HOME/.local/share/codexia-backup-postgres/socket" -U codexia_admin -d codexia)
  elif [[ $# == 1 && "$1" == codexia-db ]]; then
    query=(admin_psql codexia)
  else
    # The restore drill operates an isolated scratch PostgreSQL container with
    # NetworkMode=none. It cannot access the primary DB host socket.
    [[ $# == 2 && "$2" == postgres && "$1" == codexia-restore-* ]] ||
      die 'Only an isolated restore target may use the scratch DB SQL path'
    query=(podman exec -i "$1" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d codexia)
  fi
  if [[ "${retained_only:-}" == 1 ]]; then
    # A member without a row is an active one without `create_projects`; only that grant is retained.
    row_filter="CASE WHEN (n.nspname, c.relname) = ('public', 'member') THEN 'WHERE t.create_projects'
      WHEN n.nspname <> 'codexia_auth' THEN ''
      WHEN c.relname IN ('session','oauthAccessToken','oauthRefreshToken','oauthConsent','mcp_client_grant',
        'member_invitation','member_mcp_grant') THEN 'WHERE false'
      WHEN c.relname = 'verification' THEN \$f\$WHERE NOT ($AUTHORIZATION_CODE_PREDICATE)
        AND t.identifier <> 'codexia:first-owner-passkey:v1'
        AND t.identifier NOT LIKE 'codexia:owner-passkey-recovery:v1:%'\$f\$
      ELSE '' END"
  fi
  local row_json="CASE WHEN (n.nspname, c.relname) = ('codexia_backup', 'state')
    THEN '(to_jsonb(t) - ''executor_seen_at'')' ELSE 'to_jsonb(t)' END"
  [[ "${retained_only:-}" != 1 ]] || row_json="CASE WHEN (n.nspname, c.relname) = ('public', 'member')
    THEN '(to_jsonb(t) - ''active'' - ''updated_at'')' ELSE $row_json END"
  "${query[@]}" <<SQL | sha256sum | cut -d' ' -f1
SET TIME ZONE 'UTC';
SET DateStyle TO ISO, YMD;
SELECT obj_description('public'::regnamespace, 'pg_namespace');
SELECT format('SELECT %1\$L; SELECT %5\$s::text FROM %2\$I.%3\$I t %4\$s ORDER BY %5\$s::text COLLATE "C";',
  n.nspname || '.' || c.relname, n.nspname, c.relname, $row_filter, $row_json)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE $schema_filter AND c.relkind IN ('r','p')
ORDER BY n.nspname, c.relname
\gexec
SQL
}
require_quiesced(){
  local status=0 gate_state
  systemctl --user is-active --quiet codexia-api.service || status=$?
  case "$status" in
    0) die 'Push deployment requires the API service to be inactive';;
    3|4) ;;
    *) die 'Cannot verify API systemd unit state';;
  esac
  gate_state="$(sudo -n /usr/local/sbin/codexia-api-gate status)" || die 'Cannot verify product publication gate state'
  [[ "$gate_state" == closed ]] || die 'Push deployment requires the product publication gate to be closed'
  systemctl is-active --quiet codexia-cloudflared.service || die 'Management Tunnel connector must remain active during backup'
  status=0
  podman container exists codexia-api || status=$?
  case "$status" in
    0) [[ "$(podman inspect --format '{{.State.Running}}' codexia-api)" == false ]] || die 'API writer is still running';;
    1) ;;
    *) die 'Cannot inspect API writer';;
  esac
}
backup_artifact(){
  local destination="$1" recipient="$2" artifact_id="$3"
  require_quiesced
  local staging final db_hash verified_db_hash artifact_hash
  if [[ -z "$artifact_id" ]]; then
    artifact_id="codexia-$(date -u +%Y%m%dT%H%M%SZ)-$(cat /proc/sys/kernel/random/uuid)"
  fi
  staging="$destination/.$artifact_id.partial"; final="$destination/$artifact_id"
  [[ ! -e "$final" && ! -L "$final" ]] || die 'Backup already exists'
  mkdir "$staging"
  trap 'rm -rf -- "$staging"' EXIT
  db_hash="$(db_fingerprint)" || die 'Could not retrieve database fingerprint'
  podman exec codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"; exec pg_dump -U codexia_admin -d codexia -Fc' |
    age -r "$recipient" -o "$staging/database.dump.age"
  # Recheck the stopped state and the logical fingerprint before publication.
  require_quiesced
  verified_db_hash="$(db_fingerprint)" || die 'Could not retrieve database fingerprint during backup verification'
  [[ "$verified_db_hash" == "$db_hash" ]] || die 'Database changed during backup'
  printf 'codexia-backup/v4\n%s\n' "$db_hash" | age -r "$recipient" -o "$staging/manifest.age"
  (cd "$staging"; sha256sum database.dump.age manifest.age > SHA256SUMS)
  artifact_hash="$(sha256sum "$staging/SHA256SUMS" | cut -d' ' -f1)"
  sync -f "$staging"
  [[ ! -e "$final" ]] || die 'Backup already exists'
  mv -T -- "$staging" "$final"
  sync -f "$destination"
  trap - EXIT
  printf 'Encrypted backup committed: %s\nPublished checksum manifest sha256: %s\n' "$final" "$artifact_hash"
}
# The executor selects an approved revision, never a repository URI or shell command
# supplied by a web request. Native credential files stay with the host execution
# identity; the API does not mount these files. All calls run under the host lock.
restic_revision(){
  local revision="$1" initialize="${2:-false}" directory file repository part
  local root="$HOME/.config/codexia-backup/restic"
  [[ "$revision" =~ ^[1-9][0-9]*$ ]] || die 'Invalid backup revision'
  directory="$root/$revision"
  for file in "$HOME/.config/codexia-backup" "$root" "$directory"; do
    [[ -d "$file" && ! -L "$file" && -O "$file" && "$(stat -c %a -- "$file")" == 700 ]] ||
      die 'Restic configuration requires a private revision directory'
  done
  for file in repository password retention.json; do
    [[ -f "$directory/$file" && ! -L "$directory/$file" && -O "$directory/$file" &&
       "$(stat -c %a -- "$directory/$file")" == 600 && -s "$directory/$file" ]] ||
      die 'Restic configuration is missing or unsafe'
  done
  restic_retention_file="$directory/retention.json"
  repository="$(< "$directory/repository")"
  # Reject traversal in every repository path component even when the protected
  # revision has been produced by the authorized executor.
  local -a components
  IFS=/ read -r -a components <<< "$repository"
  for part in "${components[@]}"; do
    [[ "$part" != . && "$part" != .. ]] || die 'Invalid Restic repository path'
  done
  # The executor owns provider endpoint admission. Reject local, implicit and
  # arbitrary backends, including rclone on-the-fly connection strings.
  case "$repository" in
    s3:https://*)
      [[ "$repository" =~ ^s3:https://[a-zA-Z0-9][a-zA-Z0-9.-]*(/[A-Za-z0-9._-]+)+$ ]] ||
        die 'Invalid protected S3 repository'
      for file in aws-credentials aws-config; do
        [[ -f "$directory/$file" && ! -L "$directory/$file" && -O "$directory/$file" &&
           "$(stat -c %a -- "$directory/$file")" == 600 ]] || die 'S3 credential configuration is missing or unsafe'
      done
      restic_env=(AWS_SHARED_CREDENTIALS_FILE="$directory/aws-credentials" AWS_CONFIG_FILE="$directory/aws-config")
      ;;
    rclone:codexia:*)
      [[ "$repository" =~ ^rclone:codexia:[A-Za-z0-9_-]+(/[A-Za-z0-9._-]+)*$ ]] ||
        die 'Invalid protected rclone repository'
      [[ -f "$directory/rclone.conf" && ! -L "$directory/rclone.conf" && -O "$directory/rclone.conf" &&
         "$(stat -c %a -- "$directory/rclone.conf")" == 600 ]] || die 'rclone configuration is missing or unsafe'
      if grep -Fxq 'type = sftp' "$directory/rclone.conf"; then
        for file in sftp-private-key known_hosts; do
          [[ -f "$directory/$file" && ! -L "$directory/$file" && -O "$directory/$file" &&
             "$(stat -c %a -- "$directory/$file")" == 600 && -s "$directory/$file" ]] ||
            die 'Pinned SFTP key material is missing or unsafe'
        done
      fi
      require_commands rclone
      restic_env=(RCLONE_CONFIG="$directory/rclone.conf")
      ;;
    *) die 'Unsupported protected Restic backend';;
  esac
  restic_env+=(RESTIC_REPOSITORY_FILE="$directory/repository" RESTIC_PASSWORD_FILE="$directory/password")
  restic_identity_file="$directory/repository-id"
  if [[ "$initialize" == true ]]; then
    [[ ! -e "$restic_identity_file" && ! -L "$restic_identity_file" ]] || die 'Restic repository identity is already recorded'
    return
  fi
  [[ -f "$restic_identity_file" && ! -L "$restic_identity_file" && -O "$restic_identity_file" &&
     "$(stat -c %a -- "$restic_identity_file")" == 600 ]] || die 'Restic repository identity is missing or unsafe'
  restic_repository_id="$(< "$restic_identity_file")"
  [[ "$restic_repository_id" =~ ^[a-f0-9]{64}$ ]] || die 'Invalid protected Restic repository identity'
}
restic_command(){
  # Never inherit user-controlled Restic, AWS, rclone, proxy or SSH overrides.
  # Error output can contain provider configuration or OAuth response bodies.
  env -i HOME="$HOME" PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 \
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" \
    DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}" \
    "${restic_env[@]}" restic --no-cache "$@" 2>/dev/null
}
restic_apply_retention(){
  local dry_run="$1" days generations
  local -a args=(forget --tag codexia)
  [[ "$dry_run" == true || "$dry_run" == false ]] || die 'Invalid Restic retention operation'
  jq -e 'type == "object" and (keys == ["days", "generations"]) and (.days | type == "number" and floor == . and . >= 0 and . <= 3650) and (.generations | type == "number" and floor == . and . >= 0 and . <= 10000)' "$restic_retention_file" >/dev/null ||
    die 'Invalid protected Restic retention policy'
  days="$(jq -er '.days | tostring' "$restic_retention_file")"
  generations="$(jq -er '.generations | tostring' "$restic_retention_file")"
  if [[ "$days" == 0 && "$generations" == 0 ]]; then return 0; fi
  if [[ "$days" != 0 ]]; then args+=(--keep-within "$days"d); fi
  if [[ "$generations" != 0 ]]; then args+=(--keep-last "$generations"); fi
  if [[ "$dry_run" == true ]]; then
    args+=(--dry-run)
  else
    args+=(--prune)
  fi
  restic_command "${args[@]}" >/dev/null || die 'Restic retention operation failed'
  restic_require_identity
}
restic_observed_id(){
  restic_command cat config | jq -er '.id | select(test("^[a-f0-9]{64}$"))'
}
restic_require_identity(){
  local actual
  actual="$(restic_observed_id)" || die 'Cannot open the approved Restic repository'
  [[ "$actual" == "$restic_repository_id" ]] || die 'Restic repository identity changed'
}
restic_initialize(){
  local revision="$1" actual temporary
  local -a restic_env
  local restic_identity_file
  restic_revision "$revision" true
  # Only an explicit initialization can create a repository. Failure to open an
  # existing repository is never a signal to initialize or overwrite it.
  restic_command init --repository-version 2 >/dev/null || die 'Restic repository initialization failed'
  actual="$(restic_observed_id)" || die 'Cannot identify the initialized Restic repository'
  temporary="$(mktemp "${restic_identity_file}.XXXXXXXX")"
  trap 'rm -f -- "$temporary"' EXIT
  printf '%s\n' "$actual" > "$temporary"
  sync -f "$temporary"
  ln -- "$temporary" "$restic_identity_file" || die 'Restic repository identity already exists'
  sync -f "${restic_identity_file%/*}"
  rm -- "$temporary"
  trap - EXIT
  jq -cn --arg repositoryId "$actual" '{repositoryId:$repositoryId}'
}
restic_probe(){
  local revision="$1" actual temporary
  local -a restic_env
  local restic_identity_file
  # A revision is bound once. If init succeeded but the process stopped before
  # saving the local ID, the remote config is still readable and can be bound
  # on the next attempt without initializing a second repository.
  if [[ -e "$HOME/.config/codexia-backup/restic/$revision/repository-id" ||
        -L "$HOME/.config/codexia-backup/restic/$revision/repository-id" ]]; then
    restic_revision "$revision"
    restic_require_identity
  else
    restic_revision "$revision" true
    actual="$(restic_observed_id 2>/dev/null)" || {
      restic_command init --repository-version 2 >/dev/null || die 'Restic repository initialization failed'
      actual="$(restic_observed_id)" || die 'Cannot identify the initialized Restic repository'
    }
    temporary="$(mktemp "${restic_identity_file}.XXXXXXXX")"
    trap 'rm -f -- "$temporary"' EXIT
    printf '%s\n' "$actual" > "$temporary"
    sync -f "$temporary"
    ln -- "$temporary" "$restic_identity_file" || die 'Restic repository identity already exists'
    sync -f "${restic_identity_file%/*}"
    rm -- "$temporary"
    trap - EXIT
    restic_revision "$revision"
    restic_require_identity
  fi
  restic_command check >/dev/null || die 'Restic repository check failed'
  restic_require_identity
  restic_apply_retention true
  jq -cn --arg repositoryId "$restic_repository_id" '{repositoryId:$repositoryId,checked:true}'
}
restic_inspect(){
  local action="$1" revision="$2" snapshots
  local -a restic_env
  local restic_repository_id restic_identity_file
  restic_revision "$revision"
  restic_require_identity
  case "$action" in
    check)
      restic_command check >/dev/null || die 'Restic repository check failed'
      restic_require_identity
      jq -cn --arg repositoryId "$restic_repository_id" '{repositoryId:$repositoryId,checked:true}'
      ;;
    snapshots)
      snapshots="$(restic_command snapshots --json --tag codexia)" || die 'Cannot observe Restic snapshots'
      restic_require_identity
      jq -ec 'select(type == "array") | map({id,time,paths,tags})' <<< "$snapshots" || die 'Invalid Restic snapshot response'
      ;;
    *) die 'Unsupported Restic repository inspection';;
  esac
}
restic_snapshot_for_run(){
  restic_command snapshots --json --tag "$1"
}
backup_restic(){
  local revision="$1" run_id="$2" db_hash after_hash snapshots snapshot_id
  local tag="codexia-run-$run_id"
  local -a restic_env
  local restic_repository_id restic_identity_file
  require_quiesced
  if [[ -f "$HOME/.config/codexia-backup/restic/$revision/repository-id" ]]; then
    restic_revision "$revision"
  else
    restic_initialize "$revision"
    restic_revision "$revision"
  fi
  restic_require_identity
  snapshots="$(restic_snapshot_for_run "$tag")" || die 'Cannot observe Restic snapshots'
  if ! jq -e 'type == "array" and length == 0' <<< "$snapshots" >/dev/null; then
    jq -e 'type == "array" and length == 1 and (.[0].id | test("^[a-f0-9]{64}$"))' <<< "$snapshots" >/dev/null ||
      die 'Backup run has an ambiguous Restic snapshot result'
    local proof
    proof="$(restic_snapshot_proof "$revision" "$run_id" "$(jq -er '.[0].id' <<< "$snapshots")")" ||
      die 'Existing Restic snapshot proof failed'
    restic_apply_retention false
    printf '%s\n' "$proof"
    return
  fi
  db_hash="$(db_fingerprint)" || die 'Could not retrieve database fingerprint'
  # Restic detects a failed producer instead of publishing an apparently successful
  # snapshot of a truncated pipe. PostgreSQL compression is disabled for deduplication.
  restic_command backup --host codexia --tag codexia --tag "$tag" --tag "database-fingerprint-$db_hash" \
    --stdin-from-command --stdin-filename database.dump -- \
    podman exec codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"; exec pg_dump -U codexia_admin -d codexia -Fc -Z0' \
    >/dev/null || die 'Restic database backup failed'
  require_quiesced
  after_hash="$(db_fingerprint)" || die 'Could not retrieve database fingerprint during backup verification'
  [[ "$db_hash" == "$after_hash" ]] || die 'Database changed during backup'
  snapshots="$(restic_snapshot_for_run "$tag")" || die 'Cannot observe the completed Restic snapshot'
  snapshot_id="$(jq -er 'if type == "array" and length == 1 then .[0].id | select(test("^[a-f0-9]{64}$")) else empty end' <<< "$snapshots")" ||
    die 'Backup did not produce exactly one identified snapshot'
  local proof
  proof="$(restic_snapshot_proof "$revision" "$run_id" "$snapshot_id")" || die 'Restic snapshot proof failed'
  restic_apply_retention false
  printf '%s\n' "$proof"
}
restic_snapshot_proof(){
  local revision="$1" run_id="$2" snapshot_id="$3" snapshot fingerprint readback
  local -a restic_env
  local restic_repository_id restic_identity_file
  restic_revision "$revision"
  restic_require_identity
  snapshot="$(restic_command cat snapshot "$snapshot_id")" || die 'Cannot read the Restic snapshot metadata'
  fingerprint="$(jq -er --arg tag "codexia-run-$run_id" --arg snapshotId "$snapshot_id" '
    select($snapshotId | test("^[a-f0-9]{64}$"))
    | select(.paths == ["/database.dump"] and (.tags | index("codexia")) and (.tags | index($tag)))
    | [.tags[] | select(test("^database-fingerprint-[a-f0-9]{64}$"))]
    | select(length == 1) | .[0] | sub("^database-fingerprint-"; "")
  ' <<< "$snapshot")" || die 'Restic snapshot does not match the requested database run'
  readback="$(restic_command dump "$snapshot_id" /database.dump | sha256sum | cut -d' ' -f1)" ||
    die 'Restic snapshot readback failed'
  restic_require_identity
  [[ "$readback" =~ ^[a-f0-9]{64}$ ]] || die 'Invalid Restic readback digest'
  jq -cn --arg repositoryId "$restic_repository_id" --arg snapshotId "$snapshot_id" \
    --arg databaseFingerprint "$fingerprint" --arg dumpSha256 "$readback" \
    '{repositoryId:$repositoryId,snapshotId:$snapshotId,databaseFingerprint:$databaseFingerprint,dumpSha256:$dumpSha256}'
}

assert_restore_resource_absent(){
  local kind="$1" resource="$2" status=0
  podman "$kind" exists "$resource" || status=$?
  [[ "$status" == 1 ]] || die 'Isolated restore resource name is already in use or cannot be inspected'
}
verify_drill_candidate(){
  local candidate="$1" database="$2" ledger="$3"
  local -a run=(podman run --rm --pull=never --read-only --cap-drop all --security-opt no-new-privileges --entrypoint node)
  [[ "$(podman inspect --format '{{.HostConfig.NetworkMode}}' "$database")" == none ]] || die 'Restored database must be isolated from all networks'
  "${run[@]}" --network none "$candidate" --input-type=module -e '
    import { readFileSync } from "node:fs";
    const expectedLedger = process.argv[1];
    const identity = JSON.parse(readFileSync("/app/update-identity.json", "utf8"));
    if (identity.format !== "codexia-backend-identity/v1" || identity.profile !== "full" ||
        (expectedLedger && identity.migrationFingerprint !== expectedLedger)) process.exit(1);
  ' "$ledger" || die 'Isolated verification requires the reviewed Full backend image loaded locally'
  [[ -n "$ledger" ]] || return 0

  podman exec -i "$database" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d codexia <<'SQL'
CREATE ROLE codexia_ledger_verifier LOGIN NOINHERIT;
ALTER ROLE codexia_ledger_verifier SET default_transaction_read_only = on;
GRANT USAGE ON SCHEMA public TO codexia_ledger_verifier;
SQL
  local actual
  actual="$("${run[@]}" --network "container:$database" \
    --env 'CODEXIA_DATABASE_URL=postgres://codexia_ledger_verifier@127.0.0.1:5432/codexia?options=-c%20default_transaction_read_only%3Don' \
    "$candidate" --input-type=module -e '
      import { verifyPostgresSchema } from "@codexia/persistence-postgres";
      console.log(await verifyPostgresSchema(process.env.CODEXIA_DATABASE_URL));
    ')" || die 'Restored PostgreSQL schema release binding did not verify against the candidate'
  [[ "$actual" == "$ledger" ]] || die 'Restored PostgreSQL schema release binding differs from the reviewed candidate'
  # The binding is only an identity. The isolated administrator proves the restored catalog has zero pgschema drift.
  actual="$("${run[@]}" --network "container:$database" --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m \
    --env 'CODEXIA_DATABASE_URL=postgres://postgres@127.0.0.1:5432/codexia' \
    "$candidate" --input-type=module -e '
      import { assertPostgresSchemaConverged } from "@codexia/persistence-postgres";
      console.log(await assertPostgresSchemaConverged(process.env.CODEXIA_DATABASE_URL));
    ')" || die 'Restored PostgreSQL catalog differs from the reviewed declarative schema'
  [[ "$actual" == "$ledger" ]] || die 'Restored PostgreSQL physical schema identity differs from the reviewed candidate'
}
verify_drill_candidate_api(){
  local candidate="$1" database="$2" api_name="$3"
  local auth_password app_password
  local env_file ready=false actual_image database_id network_mode
  [[ "$candidate_api_ready" == true ]] || return 0
  [[ "$(podman inspect --format '{{.HostConfig.NetworkMode}}' "$database")" == none ]] ||
    die 'Restored database must be isolated from all networks before candidate API readiness'
  auth_password="$(cat /proc/sys/kernel/random/uuid | tr -d '-')$(cat /proc/sys/kernel/random/uuid | tr -d '-')"
  app_password="$(cat /proc/sys/kernel/random/uuid | tr -d '-')$(cat /proc/sys/kernel/random/uuid | tr -d '-')"
  api_runtime_dir="$(mktemp -d "$STATE_DIR/restore-drill-api-$suffix.XXXXXX")" || die 'Could not create private candidate API settings directory'
  chmod 0700 "$api_runtime_dir"
  env_file="$api_runtime_dir/runtime.env"
  cp -- "$candidate_runtime_settings" "$env_file"
  printf '%s\n' \
    'CODEXIA_AUTH_MODE=better-auth' \
    "CODEXIA_AUTH_DATABASE_URL=postgres://codexia_auth_runtime:$auth_password@127.0.0.1:5432/codexia" \
    "CODEXIA_AUTH_SECRET=$candidate_auth_secret" \
    "CODEXIA_OAUTH_INTROSPECTION_CLIENT_SECRET=$candidate_introspection_secret" \
    'CODEXIA_DATABASE_PASSWORD_FILE=/run/secrets/app-password' \
    'CODEXIA_DATABASE_USER=codexia' \
    'CODEXIA_DATABASE_NAME=codexia' \
    'CODEXIA_DATABASE_HOST=127.0.0.1' \
    'CODEXIA_TRUST_PROXY=1' \
    'CODEXIA_PROFILE=full' \
    'HOST=0.0.0.0' \
    'PORT=3000' \
    'CODEXIA_DATA_DIR=/data' >> "$env_file"
  chmod 0600 "$env_file"
  printf '%s' "$app_password" > "$api_runtime_dir/app-password"
  chmod 0444 "$api_runtime_dir/app-password"
  if ! podman exec -i "$database" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d codexia \
    -v auth_password="$auth_password" -v app_password="$app_password" < <(cat <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'codexia_auth') THEN
    RAISE EXCEPTION 'restored Better Auth schema is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'codexia_auth') THEN
    RAISE EXCEPTION 'restored Better Auth catalog is empty';
  END IF;
END $$;
CREATE ROLE codexia_auth_runtime LOGIN PASSWORD :'auth_password';
ALTER ROLE codexia LOGIN PASSWORD :'app_password';
GRANT CONNECT ON DATABASE codexia TO codexia, codexia_auth_runtime;
SQL
    auth_ownership_sql) >/dev/null
  then
    die 'Could not provision isolated candidate API database roles'
  fi
  # pg_restore --no-owner leaves postgres as owner. Converge the restored catalog to the same
  # NOLOGIN-owner model as production: the application login receives DML only.
  podman run --rm --pull=never --read-only --cap-drop all --security-opt no-new-privileges --entrypoint node \
    --network "container:$database" --env 'CODEXIA_DATABASE_URL=postgres://postgres@127.0.0.1:5432/codexia' \
    "$candidate" --input-type=module -e '
      import { reconcilePostgresPrivileges } from "@codexia/persistence-postgres";
      await reconcilePostgresPrivileges(process.env.CODEXIA_DATABASE_URL, { ownerRole: "codexia_owner", applicationRole: "codexia" });
    ' || die 'Could not apply the production database ownership model to the isolated restore'
  assert_restore_resource_absent container "$api_name"
  api_created=true
  podman run -d --pull=never --name "$api_name" --label "$label=$suffix" \
    --network "container:$database" --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m \
    --tmpfs /data:rw,nosuid,nodev,noexec,size=64m,mode=1777 --cap-drop all --security-opt no-new-privileges \
    --volume "$api_runtime_dir/app-password:/run/secrets/app-password:ro" \
    --env-file "$env_file" "$candidate" >/dev/null ||
    die 'Could not start the digest-pinned candidate API on the isolated restored database'
  actual_image="$(podman inspect --format '{{.Config.Image}}' "$api_name" 2>/dev/null || true)"
  [[ "$actual_image" == "$candidate" ]] || die 'Isolated candidate API image identity differs from the reviewed digest'
  database_id="$(podman inspect --format '{{.Id}}' "$database")"
  network_mode="$(podman inspect --format '{{.HostConfig.NetworkMode}}' "$api_name")"
  [[ "$database_id" =~ ^[a-f0-9]{64}$ &&
     ( "$network_mode" == "container:$database_id" || "$network_mode" == "container:$database" ) ]] ||
    die 'Isolated candidate API escaped the restored database network namespace'
  for attempt in $(seq 1 60); do
    if [[ "$(podman inspect --format '{{.State.Running}}' "$api_name" 2>/dev/null || true)" != true ]]; then break; fi
    if podman exec "$api_name" node -e 'fetch("http://127.0.0.1:3000/health/ready").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 1
  done
  [[ "$ready" == true ]] || die 'Isolated candidate API readiness failed on the restored database'
  podman exec "$api_name" node /app/node_modules/@codexia/api/dist/verify-auth-clients.js >/dev/null 2>&1 ||
    die 'Restored Better Auth schema or configured client catalog failed candidate verification'
}

# The restored catalog is owned by the restoring superuser. Both the drill and the production restore rebind it.
auth_ownership_sql(){
  cat <<'SQL'
ALTER SCHEMA codexia_auth OWNER TO codexia_auth_runtime;
SELECT format('ALTER %s %I.%I OWNER TO codexia_auth_runtime',
              CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
                WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
              n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'codexia_auth' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
ORDER BY (c.relkind = 'S'), c.relname
\gexec
SQL
}
# psql and pg_restore as the administrator inside the running database container.
admin_psql(){
  podman exec -i codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"; db="$1"; shift
    exec psql -X -qAt -v ON_ERROR_STOP=1 -U codexia_admin -d "$db" "$@"' sh "$@"
}
database_oid(){
  admin_psql postgres -v name="$1" <<< "SELECT oid FROM pg_database WHERE datname = :'name';"
}
# The state the base runtime leaves: owned by codexia_owner, the default public schema, and no object of any kind.
# Every object in a namespace depends on it, which also covers operators, collations and text search objects.
database_is_empty(){
  [[ "$(admin_psql codexia <<'SQL'
SELECT (SELECT datdba = 'codexia_owner'::regrole FROM pg_database WHERE datname = current_database())
  AND (SELECT nspowner = 'pg_database_owner'::regrole FROM pg_namespace WHERE nspname = 'public')
  AND NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema') AND nspname !~ '^pg_'
    UNION ALL SELECT 1 FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass AND refobjid = 'public'::regnamespace
    UNION ALL SELECT 1 FROM pg_event_trigger
    UNION ALL SELECT 1 FROM pg_publication
    UNION ALL SELECT 1 FROM pg_foreign_server
    UNION ALL SELECT 1 FROM pg_foreign_data_wrapper
    UNION ALL SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql'
    UNION ALL SELECT 1 FROM pg_largeobject_metadata
  );
SQL
)" == t ]]
}
write_journal(){
  local temporary="$journal.tmp"
  jq -cn --arg operationId "$operation_id" --arg artifactSha256 "$artifact_hash" --arg clusterId "$cluster_id" \
    --arg sourceOid "$source_oid" --arg targetOid "$target_oid" --arg releaseImage "$release_image" \
    --arg releaseLedger "$release_ledger" --arg writerStoppedEvidenceSha256 "$writer_evidence" \
    --argjson revocation "${revocation:-null}" \
    '{format: "codexia-restore-transaction/v1", $operationId, $artifactSha256, $clusterId, $sourceOid, $targetOid,
      $releaseImage, $releaseLedger, $writerStoppedEvidenceSha256}
      + (if $revocation == null then {} else {$revocation} end)' > "$temporary"
  sync -f "$temporary"
  mv -T -- "$temporary" "$journal"
  sync -f "$STATE_DIR"
}
require_restore_quiesced(){
  require_quiesced
  local status=0
  systemctl --user is-active --quiet codexia-backup-executor.service || status=$?
  [[ "$status" == 3 || "$status" == 4 ]] || die 'Restore requires the backup executor to be stopped'
}
# The release that produced the backup converges ownership and privileges; a different candidate is never used.
converge_restored_database(){
  local password has_backup actual
  admin_psql codexia <<< "$(printf '%s\n' 'GRANT CONNECT ON DATABASE codexia TO codexia, codexia_auth_runtime;' \
    'ALTER ROLE codexia_auth_runtime IN DATABASE codexia SET search_path TO codexia_auth;'; auth_ownership_sql)" >/dev/null
  has_backup="$(admin_psql codexia <<< "SELECT to_regnamespace('codexia_backup') IS NOT NULL;")"
  [[ "$has_backup" != t ]] ||
    admin_psql codexia <<< 'GRANT CONNECT ON DATABASE codexia TO codexia_backup_api, codexia_backup_executor;' >/dev/null
  password="$(podman secret inspect --showsecret --format '{{.SecretData}}' codexia-postgres-admin-password)" ||
    die 'Unable to read PostgreSQL administrator Secret'
  [[ "$password" =~ ^[a-fA-F0-9]{64}$ ]] || die 'Invalid PostgreSQL administrator Secret'
  local -x CODEXIA_DATABASE_URL="postgres://codexia_admin:$password@127.0.0.1:5432/codexia"
  actual="$(podman run --rm --pull=never --read-only --cap-drop all --security-opt no-new-privileges \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m --network container:codexia-db --env CODEXIA_DATABASE_URL \
    --entrypoint node "$release_image" --input-type=module -e '
      import * as persistence from "@codexia/persistence-postgres";
      const url = process.env.CODEXIA_DATABASE_URL;
      await persistence.reconcilePostgresPrivileges(url, { ownerRole: "codexia_owner", applicationRole: "codexia" });
      if (process.argv[1] === "t") await persistence.convergeBackupSchema(url);
      console.log(await persistence.verifyPostgresSchema(url));
    ' "$has_backup")" || die 'The acquiring release could not converge the restored database'
  [[ "$actual" == "$release_ledger" ]] || die 'Restored schema binding differs from the acquiring release'
}
# A restore point predates later sign-outs, revocations, permission removals and member suspensions. None of those
# credentials, invitations, MCP permissions or active members may be published again, so they are withdrawn in one
# transaction before the API can start. The owner enables the members who should return.
revocable_counts(){
  local grants='0' members='0' delegations='0' invitations='0'
  # A restore point acquired before additional users existed has none of their tables.
  if [[ "$(admin_psql codexia <<< "SELECT to_regclass('codexia_auth.member') IS NOT NULL;")" == t ]]; then
    members='(SELECT count(*) FROM codexia_auth.member m LEFT JOIN public.member a ON a.user_id = m.id
    WHERE a.active IS DISTINCT FROM false)'
    delegations='(SELECT count(*) FROM codexia_auth.member_mcp_grant)'
    invitations='(SELECT count(*) FROM codexia_auth.member_invitation WHERE consumed_at IS NULL AND revoked_at IS NULL)'
  fi
  [[ "$(admin_psql codexia <<< "SELECT to_regclass('codexia_auth.mcp_client_grant') IS NOT NULL;")" != t ]] ||
    grants='(SELECT count(*) FROM codexia_auth.mcp_client_grant)'
  admin_psql codexia <<SQL
SELECT json_build_object(
  'sessions', (SELECT count(*) FROM codexia_auth.session),
  'consents', (SELECT count(*) FROM codexia_auth."oauthConsent"),
  'authorizationCodes',
    (SELECT count(*) FROM codexia_auth.verification WHERE $AUTHORIZATION_CODE_PREDICATE),
  'firstOwnerGrants',
    (SELECT count(*) FROM codexia_auth.verification WHERE identifier = 'codexia:first-owner-passkey:v1'),
  'ownerRecoveryGrants',
    (SELECT count(*) FROM codexia_auth.verification WHERE identifier LIKE 'codexia:owner-passkey-recovery:v1:%'),
  'accessTokens', (SELECT count(*) FROM codexia_auth."oauthAccessToken"),
  'refreshTokens', (SELECT count(*) FROM codexia_auth."oauthRefreshToken"),
  'mcpPermissions', $grants,
  'activeMembers', $members,
  'memberDelegations', $delegations,
  'pendingInvitations', $invitations);
SQL
}
revoke_restored_credentials(){
  admin_psql codexia -v "authorization_code_predicate=$AUTHORIZATION_CODE_PREDICATE" <<'SQL' >/dev/null
BEGIN;
DELETE FROM codexia_auth."oauthAccessToken";
DELETE FROM codexia_auth."oauthRefreshToken";
DELETE FROM codexia_auth."oauthConsent";
DELETE FROM codexia_auth.verification WHERE :authorization_code_predicate;
DELETE FROM codexia_auth.verification
  WHERE identifier = 'codexia:first-owner-passkey:v1'
     OR identifier LIKE 'codexia:owner-passkey-recovery:v1:%';
DELETE FROM codexia_auth.session;
SELECT to_regclass('codexia_auth.member') IS NOT NULL AS has_members
\gset
\if :has_members
DELETE FROM codexia_auth.member_mcp_grant;
UPDATE codexia_auth.member_invitation SET revoked_at = clock_timestamp(), link_state = NULL
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
INSERT INTO public.member (user_id, active) SELECT id, false FROM codexia_auth.member
  ON CONFLICT (user_id) DO UPDATE SET active = false, updated_at = clock_timestamp();
\endif
SELECT 'DELETE FROM codexia_auth.mcp_client_grant' WHERE to_regclass('codexia_auth.mcp_client_grant') IS NOT NULL
\gexec
COMMIT;
SQL
}
retained_fingerprint(){
  local retained_only=1
  db_fingerprint codexia-db
}
# The restored rows match the backup, or, once revocation was recorded, differ from it only by the revoked rows.
require_restored_data(){
  if [[ -z "$revocation" ]]; then
    [[ "$(manifest_format="$recorded_format" db_fingerprint codexia-db)" == "$expected" ]] || die "$1"
  else
    [[ "$(retained_fingerprint)" == "$(jq -r .retainedFingerprint <<< "$revocation")" ]] || die "$1"
  fi
}
require_current_revocation_record(){
  [[ -z "$revocation" ]] && return 0
  jq -e '(.retainedFingerprint | type == "string" and test("^[a-f0-9]{64}$")) and
    (.revoked | type == "object" and (keys == ["accessTokens", "activeMembers", "authorizationCodes", "consents",
      "firstOwnerGrants", "mcpPermissions", "memberDelegations", "ownerRecoveryGrants", "pendingInvitations",
      "refreshTokens", "sessions"]))' <<< "$revocation" >/dev/null ||
    die 'Pending restore revocation record is older or incomplete; preserve it for operator review'
}
restore_database(){
  local dir="$1" identity="$2" current quarantine quarantined='' expected manifest
  local -a fields
  revocation=''
  require_commands jq
  [[ -d "$STATE_DIR" && ! -L "$STATE_DIR" && -O "$STATE_DIR" && "$(stat -c '%a' -- "$STATE_DIR")" == 700 ]] ||
    die 'Restore evidence requires the protected deployment state directory'
  journal="$STATE_DIR/deploy-transaction.json"
  quarantine="codexia_before_${operation_id//-/_}"
  require_restore_quiesced
  artifact_hash="$(validate_artifact "$dir")"
  [[ "$artifact_hash" == "$approved_hash" ]] || die 'Backup artifact differs from the independent receipt'
  [[ "$(admin_psql postgres <<< 'SELECT system_identifier FROM pg_control_system();')" == "$cluster_id" ]] ||
    die 'This is not the approved PostgreSQL cluster'
  manifest="$(age -d -i "$identity" "$dir/manifest.age")"
  mapfile -t fields <<< "$manifest"
  [[ "${#fields[@]}" == 2 && "${fields[0]}" =~ ^codexia-backup/v[34]$ && "${fields[1]}" =~ ^[0-9a-f]{64}$ ]] ||
    die 'Invalid decrypted backup manifest'
  recorded_format="${fields[0]}"; expected="${fields[1]}"
  podman run --rm --pull=never --network none --read-only --cap-drop all --security-opt no-new-privileges \
    --entrypoint node "$release_image" --input-type=module -e '
      import { readFileSync } from "node:fs";
      const identity = JSON.parse(readFileSync("/app/update-identity.json", "utf8"));
      if (identity.migrationFingerprint !== process.argv[1]) process.exit(1);
    ' "$release_ledger" || die 'Load the reviewed image of the release that acquired the backup'

  if [[ -e "$journal" || -L "$journal" ]]; then
    # Resume only this operation with the inputs it was approved with; anything else stays untouched.
    [[ -f "$journal" && ! -L "$journal" ]] && jq -e --arg id "$operation_id" --arg artifact "$artifact_hash" \
      --arg cluster "$cluster_id" --arg source "$source_oid" --arg target "$target_oid" --arg image "$release_image" \
      --arg ledger "$release_ledger" --arg writer "$writer_evidence" \
      '.format == "codexia-restore-transaction/v1" and .operationId == $id and .artifactSha256 == $artifact and
       .clusterId == $cluster and .sourceOid == $source and ($source != "" or .targetOid == $target) and
       .releaseImage == $image and .releaseLedger == $ledger and .writerStoppedEvidenceSha256 == $writer' "$journal" >/dev/null ||
      die 'Another deployment or restore transaction is pending; it is left unchanged'
    target_oid="$(jq -r .targetOid "$journal")"
    revocation="$(jq -c '.revocation // empty' "$journal")"
    require_current_revocation_record
  else
    current="$(database_oid codexia)"
    if [[ -n "$source_oid" ]]; then
      [[ "$current" == "$source_oid" && -z "$(database_oid "$quarantine")" ]] ||
        die 'The current database is not the one the approval names'
    else
      [[ -n "$target_oid" && "$current" == "$target_oid" ]] && database_is_empty ||
        die 'The approved empty database is absent or not empty'
    fi
    write_journal
  fi

  current="$(database_oid codexia)"
  if [[ -n "$source_oid" ]]; then
    quarantined="$(database_oid "$quarantine")"
    if [[ "$current" == "$source_oid" && -z "$quarantined" ]]; then
      admin_psql postgres -v name="$quarantine" <<'SQL' >/dev/null
ALTER DATABASE codexia ALLOW_CONNECTIONS false;
SELECT pg_terminate_backend(pid, 30000) FROM pg_stat_activity WHERE datname = 'codexia';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = 'codexia') THEN RAISE EXCEPTION 'connections remain'; END IF;
END $$;
ALTER DATABASE codexia RENAME TO :"name";
SQL
      current=''; quarantined="$source_oid"
    fi
    [[ "$quarantined" == "$source_oid" ]] || die 'The quarantined database does not match the journal'
    if [[ -z "$current" ]]; then
      admin_psql postgres <<< 'CREATE DATABASE codexia OWNER codexia_owner TEMPLATE template0;' >/dev/null
      current="$(database_oid codexia)"
    fi
  fi
  if [[ -z "$target_oid" ]]; then
    database_is_empty || die 'An unrecorded database holds objects; stopped for operator review'
    target_oid="$current"
    write_journal
  fi
  [[ "$current" == "$target_oid" ]] || die 'The restore target database was replaced'

  if database_is_empty; then
    age -d -i "$identity" "$dir/database.dump.age" |
      podman exec -i codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"
        exec pg_restore --single-transaction --exit-on-error --no-owner -U codexia_admin -d codexia' ||
      die 'Restore failed; the database stays empty and publication stays closed'
  fi
  require_restored_data 'Restored database logical fingerprint mismatch'
  if [[ -n "$source_oid" ]]; then
    # Database-level grants belong to the database, not to the dump.
    admin_psql postgres -v name="$quarantine" <<'SQL' >/dev/null
SELECT 'REVOKE ALL ON DATABASE codexia FROM PUBLIC' FROM pg_database WHERE datname = :'name' AND datacl IS NOT NULL
\gexec
SELECT format('GRANT %s ON DATABASE codexia TO %s', a.privilege_type,
              CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END)
FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = :'name'
\gexec
SQL
  fi
  converge_restored_database
  require_restored_data 'Convergence changed the restored data'
  require_restore_quiesced
  # Recording the baseline first makes an interrupted revocation resumable without accepting any other change.
  if [[ -z "$revocation" ]]; then
    revocation="$(jq -cn --arg retainedFingerprint "$(retained_fingerprint)" --argjson revoked "$(revocable_counts)" \
      '{$retainedFingerprint, $revoked}')" || die 'Could not record the credential revocation baseline'
    write_journal
  fi
  revoke_restored_credentials || die 'Could not revoke restored credentials; publication stays closed'
  [[ "$(revocable_counts | jq '[.[]] | add')" == 0 ]] || die 'Restored credentials remain; publication stays closed'
  require_restored_data 'Credential revocation changed other restored data'
  require_restore_quiesced
  local evidence="$STATE_DIR/restore-$operation_id.json" evidence_temp
  evidence_temp="$(mktemp -- "$STATE_DIR/.restore-$operation_id.XXXXXX")" || die 'Could not create private restore evidence'
  chmod 0600 -- "$evidence_temp"
  jq -cn --arg operationId "$operation_id" --arg backupId "$(basename -- "$dir")" --arg artifactSha256 "$artifact_hash" \
    --arg clusterId "$cluster_id" --arg databaseOid "$target_oid" --arg quarantinedOid "$source_oid" \
    --arg databaseFingerprint "$expected" --arg writerStoppedEvidenceSha256 "$writer_evidence" \
    --arg releaseImage "$release_image" --arg releaseLedger "$release_ledger" \
    --argjson revocation "$revocation" \
    '{format: "codexia-restore-evidence/v1", $operationId, $backupId, $artifactSha256, $clusterId, $databaseOid,
      $quarantinedOid, $databaseFingerprint, $writerStoppedEvidenceSha256, $releaseImage, $releaseLedger} + $revocation' > "$evidence_temp"
  [[ "$(stat -c '%u:%a:%h' -- "$evidence_temp")" == "$EUID:600:1" ]] || die 'Restore evidence metadata is not protected'
  sync -f "$evidence_temp"
  mv -T -- "$evidence_temp" "$evidence"
  rm -- "$journal"
  sync -f "$STATE_DIR"
  printf 'Production database restored and left unpublished; evidence: %s\n' "$evidence"
}

case "${1:-}" in
  fingerprint-restored-target)
    require_quiesced
    # Publication compares what a restore keeps; the revoked rows are verified absent by the preflight observer.
    retained_only=1
    database_hash="$(db_fingerprint)" || die 'Could not fingerprint restored database'
    require_quiesced
    printf '{"databaseFingerprint":"%s"}\n' "$database_hash"
    ;;
  restic-init-locked)
    restic_initialize "$2"
    ;;
  restic-probe-locked)
    restic_probe "$2"
    ;;
  restic-check-locked)
    restic_inspect check "$2"
    ;;
  restic-snapshots-locked)
    restic_inspect snapshots "$2"
    ;;
  restic-backup-locked)
    backup_restic "$2" "$3"
    ;;
  restic-verify-run)
    [[ $# == 3 && "$3" =~ ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$ ]] ||
      die 'Restic recovery requires a revision and run ID'
    restic_revision "$2"
    restic_require_identity
    recovered="$(restic_snapshot_for_run "codexia-run-$3")" || die 'Cannot observe Restic run recovery state'
    if jq -e 'type == "array" and length == 0' <<< "$recovered" >/dev/null; then
      jq -cn --arg repositoryId "$restic_repository_id" '{repositoryId:$repositoryId,found:false}'
    else
      jq -e 'type == "array" and length == 1 and (.[0].id | test("^[a-f0-9]{64}$"))' <<< "$recovered" >/dev/null ||
        die 'Restic run recovery is ambiguous'
      proof="$(restic_snapshot_proof "$2" "$3" "$(jq -er '.[0].id' <<< "$recovered")")" ||
        die 'Restic run recovery proof failed'
      restic_apply_retention false
      jq -ec '. + {found:true}' <<< "$proof"
    fi
    ;;
  backup-locked)
    backup_directory "$2"
    [[ "$3" =~ ^age1[0-9a-z]+$ ]] || die 'Provide an age public recipient, not a private key'
    backup_artifact "$2" "$3" "${10:-}"
    ;;
  drill|restic-drill)
    [[ ( $# == 4 || $# == 8 || $# == 15 ) && "$4" == --approved ]] ||
      die 'Restore drill requires explicit approval'
    if [[ "$operation" == restic-drill ]]; then
      [[ "$2" =~ ^[1-9][0-9]*$ && "$3" =~ ^[a-f0-9]{64}$ ]] ||
        die 'Usage: restic-drill REVISION SNAPSHOT_ID --approved [candidate verification options]'
    else
      [[ "$2" == /* && -d "$2" && ! -L "$2" && "$3" == /* && -f "$3" && ! -L "$3" && -r "$3" ]] ||
        die 'Usage: drill /absolute/backup/directory /absolute/private/age-identity --approved [candidate verification options]'
    fi
    candidate=; ledger=; candidate_api_ready=false; candidate_runtime_settings=
    if [[ $# -ge 8 ]]; then
      [[ "$5" == --candidate-full-image && "${CODEXIA_IMAGE_REPOSITORY:-}" =~ ^ghcr\.io/[a-z0-9][a-z0-9-]*/codexia-backend$ &&
         "${6%@*}" == "$CODEXIA_IMAGE_REPOSITORY" && "${6##*@}" =~ ^sha256:[a-f0-9]{64}$ ]] ||
        die 'Use a digest-pinned reviewed Full backend image from the independently verified recovery repository'
      candidate="$6"
      [[ "$7" == --candidate-ledger && "$8" =~ ^sha256:[a-f0-9]{64}$ ]] || die 'Use a digest-pinned candidate schema release binding'
      ledger="$8"
    fi
    if [[ $# == 15 ]]; then
      [[ "$9" == --candidate-api-ready && "${10}" == --candidate-runtime-settings &&
         "${11}" == /* && "${12}" == --candidate-introspection-secret-file && "${13}" == /* &&
         "${14}" == --candidate-auth-secret-file && "${15}" == /* ]] ||
        die 'Candidate API readiness requires private immutable runtime settings, introspection secret and protected root auth secret files'
      candidate_api_ready=true
      candidate_runtime_settings="${11}"
      [[ -f "$candidate_runtime_settings" && ! -L "$candidate_runtime_settings" && -r "$candidate_runtime_settings" ]] ||
        die 'Candidate runtime settings must be a readable private regular file'
      settings_mode="$(stat -Lc '%a' -- "$candidate_runtime_settings")"
      settings_owner="$(stat -Lc '%u' -- "$candidate_runtime_settings")"
      [[ ( "$settings_mode" == 400 || "$settings_mode" == 600 ) && "$settings_owner" == "$(id -u)" ]] ||
        die 'Candidate runtime settings must be owned by the recovery user and mode 0400 or 0600'
      declare -A runtime_settings=()
      while IFS= read -r setting_line || [[ -n "$setting_line" ]]; do
        [[ -z "$setting_line" || "$setting_line" == \#* ]] && continue
        [[ "$setting_line" =~ ^(CODEXIA_[A-Z0-9_]+)=([!-~]*)$ ]] || die 'Candidate runtime settings contain an invalid line'
        setting_key="${BASH_REMATCH[1]}"; setting_value="${BASH_REMATCH[2]}"
        case "$setting_key" in
          CODEXIA_PUBLIC_ORIGIN|CODEXIA_OIDC_ALLOWED_ORIGINS|CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID|CODEXIA_OAUTH_OWNER_SUBJECT|CODEXIA_OAUTH_OWNER_CLIENT_IDS|CODEXIA_API_AUDIENCE) ;;
          *) die 'Candidate runtime settings contain an unsupported or secret field';;
        esac
        [[ ! -v runtime_settings[$setting_key] ]] || die 'Candidate runtime settings contain a duplicate field'
        runtime_settings[$setting_key]="$setting_value"
      done < "$candidate_runtime_settings"
      [[ "${runtime_settings[CODEXIA_PUBLIC_ORIGIN]:-}" =~ ^https://[^/[:space:]]+$ &&
         "${runtime_settings[CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID]:-}" =~ ^[a-zA-Z0-9._:/|+-]+$ &&
         "${runtime_settings[CODEXIA_OAUTH_OWNER_SUBJECT]:-}" =~ ^[a-zA-Z0-9._@:/|+-]+$ &&
         "${runtime_settings[CODEXIA_OAUTH_OWNER_CLIENT_IDS]:-}" =~ ^[a-zA-Z0-9._:/|+-]+(,[a-zA-Z0-9._:/|+-]+)*$ ]] ||
        die 'Candidate runtime settings are missing required Better Auth identifiers'
      candidate_introspection_secret_file="${13}"
      [[ -f "$candidate_introspection_secret_file" && ! -L "$candidate_introspection_secret_file" && -r "$candidate_introspection_secret_file" ]] ||
        die 'Candidate introspection secret must be a readable private regular file'
      secret_mode="$(stat -Lc '%a' -- "$candidate_introspection_secret_file")"
      secret_owner="$(stat -Lc '%u' -- "$candidate_introspection_secret_file")"
      [[ ( "$secret_mode" == 400 || "$secret_mode" == 600 ) && "$secret_owner" == "$(id -u)" ]] ||
        die 'Candidate introspection secret must be owned by the recovery user and mode 0400 or 0600'
      candidate_introspection_secret="$(cat -- "$candidate_introspection_secret_file")"
      [[ "$candidate_introspection_secret" =~ ^[A-Za-z0-9._~+-]{32,512}$ ]] ||
        die 'Candidate introspection secret has an invalid format'
      # The restored client secrets are encrypted under a key derived from the protected root
      # auth secret. The drill must use that same value; it never rotates or re-seals it.
      candidate_auth_secret_file="${15}"
      [[ -f "$candidate_auth_secret_file" && ! -L "$candidate_auth_secret_file" && -r "$candidate_auth_secret_file" ]] ||
        die 'Candidate root auth secret must be a readable private regular file'
      auth_secret_mode="$(stat -Lc '%a' -- "$candidate_auth_secret_file")"
      auth_secret_owner="$(stat -Lc '%u' -- "$candidate_auth_secret_file")"
      [[ ( "$auth_secret_mode" == 400 || "$auth_secret_mode" == 600 ) && "$auth_secret_owner" == "$(id -u)" ]] ||
        die 'Candidate root auth secret must be owned by the recovery user and mode 0400 or 0600'
      candidate_auth_secret="$(cat -- "$candidate_auth_secret_file")"
      [[ "$candidate_auth_secret" =~ ^[!-~]{32,512}$ ]] ||
        die 'Candidate root auth secret has an invalid format'
    fi
    if [[ "$operation" == restic-drill ]]; then
      restic_revision "$2"
      restic_require_identity
      snapshot_id="$3"
      snapshot="$(restic_command cat snapshot "$snapshot_id")" || die 'Cannot read the selected Restic snapshot'
      restic_run_id="$(jq -er '
        [.tags[] | select(test("^codexia-run-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"))]
        | select(length == 1) | .[0] | sub("^codexia-run-"; "")
      ' <<< "$snapshot")" || die 'Snapshot does not identify one Codexia backup run'
      restic_proof="$(restic_snapshot_proof "$2" "$restic_run_id" "$snapshot_id")"
      fingerprint="$(jq -er '
        select(.paths == ["/database.dump"] and (.tags | index("codexia")))
        | [.tags[] | select(test("^database-fingerprint-[a-f0-9]{64}$"))]
        | select(length == 1) | .[0] | sub("^database-fingerprint-"; "")
      ' <<< "$snapshot")" || die 'Snapshot lacks a unique Codexia database fingerprint'
      [[ "$(jq -er '.databaseFingerprint' <<< "$restic_proof")" == "$fingerprint" ]] ||
        die 'Restic snapshot fingerprint and readback proof differ'
      restic_dump_sha="$(jq -er '.dumpSha256' <<< "$restic_proof")"
      fields=(codexia-backup/v4 "$fingerprint")
    else
      backup_directory "$2" read
      identity_mode="$(stat -Lc '%a' -- "$3")"
      identity_owner="$(stat -Lc '%u' -- "$3")"
      [[ "$identity_mode" == 400 || "$identity_mode" == 600 ]] || die 'Recovery identity must be mode 0400 or 0600'
      [[ "$identity_owner" == "$(id -u)" ]] || die 'Recovery identity must be owned by the current recovery user'
      dir="$(realpath -- "$2")"
      # Validate fixed ciphertext names, never execute filenames from the checksum file.
      artifact_hash="$(validate_artifact "$dir")"
      manifest="$(age -d -i "$3" "$dir/manifest.age")"
      mapfile -t fields <<< "$manifest"
      [[ "${#fields[@]}" == 2 && "${fields[0]}" =~ ^codexia-backup/v[34]$ && "${fields[1]}" =~ ^[0-9a-f]{64}$ ]] || die 'Invalid decrypted backup manifest'
    fi
    suffix="$(cat /proc/sys/kernel/random/uuid)"
    db="codexia-restore-drill-$suffix"; data="$db-data"
    api_name="$db-api"; api_created=false; api_runtime_dir=''
    label="io.codexia.restore-drill"
    db_created=false; data_created=false
    cleanup_restore_resources(){
      local failed=0 status actual_label resource created
      if [[ "$api_created" == true ]]; then
        status=0; podman container exists "$api_name" >/dev/null 2>&1 || status=$?
        if [[ "$status" == 0 ]]; then
          if ! actual_label="$(podman inspect --format "{{index .Config.Labels \"$label\"}}" "$api_name" 2>/dev/null)"; then
            printf '%s\n' 'Restore drill cleanup failed: could not inspect isolated candidate API ownership' >&2; failed=1
          elif [[ "$actual_label" != "$suffix" ]]; then
            printf '%s\n' 'Restore drill cleanup failed: isolated candidate API ownership changed' >&2; failed=1
          elif ! podman rm -f "$api_name" >/dev/null 2>&1; then
            printf '%s\n' 'Restore drill cleanup failed: isolated candidate API removal failed' >&2; failed=1
          fi
        elif [[ "$status" != 1 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated candidate API state is unobservable' >&2; failed=1
        fi
        status=0; podman container exists "$api_name" >/dev/null 2>&1 || status=$?
        if [[ "$status" == 0 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated candidate API remains' >&2; failed=1
        elif [[ "$status" != 1 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated candidate API absence is unobservable' >&2; failed=1
        fi
      fi
      if [[ "$db_created" == true ]]; then
        status=0; podman container exists "$db" >/dev/null 2>&1 || status=$?
        if [[ "$status" == 0 ]]; then
          if ! actual_label="$(podman inspect --format "{{index .Config.Labels \"$label\"}}" "$db" 2>/dev/null)"; then
            printf '%s\n' 'Restore drill cleanup failed: could not inspect isolated database container ownership' >&2; failed=1
          elif [[ "$actual_label" != "$suffix" ]]; then
            printf '%s\n' 'Restore drill cleanup failed: isolated database container ownership changed' >&2; failed=1
          elif ! podman rm -f "$db" >/dev/null 2>&1; then
            printf '%s\n' 'Restore drill cleanup failed: isolated database container removal failed' >&2; failed=1
          fi
        elif [[ "$status" != 1 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated database container state is unobservable' >&2; failed=1
        fi
        status=0; podman container exists "$db" >/dev/null 2>&1 || status=$?
        if [[ "$status" == 0 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated database container remains' >&2; failed=1
        elif [[ "$status" != 1 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated database container absence is unobservable' >&2; failed=1
        fi
      fi
      for resource in "$data"; do
        created="$data_created"
        [[ "$created" == true ]] || continue
        status=0; podman volume exists "$resource" >/dev/null 2>&1 || status=$?
        if [[ "$status" == 0 ]]; then
          if ! actual_label="$(podman volume inspect --format "{{index .Labels \"$label\"}}" "$resource" 2>/dev/null)"; then
            printf '%s\n' 'Restore drill cleanup failed: could not inspect isolated volume ownership' >&2; failed=1
          elif [[ "$actual_label" != "$suffix" ]]; then
            printf '%s\n' 'Restore drill cleanup failed: isolated volume ownership changed' >&2; failed=1
          elif ! podman volume rm "$resource" >/dev/null 2>&1; then
            printf '%s\n' 'Restore drill cleanup failed: isolated volume removal failed' >&2; failed=1
          fi
        elif [[ "$status" != 1 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated volume state is unobservable' >&2; failed=1
        fi
        status=0; podman volume exists "$resource" >/dev/null 2>&1 || status=$?
        if [[ "$status" == 0 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated volume remains' >&2; failed=1
        elif [[ "$status" != 1 ]]; then
          printf '%s\n' 'Restore drill cleanup failed: isolated volume absence is unobservable' >&2; failed=1
        fi
      done
      if [[ -n "$api_runtime_dir" ]]; then rm -rf -- "$api_runtime_dir" || failed=1; fi
      return "$failed"
    }
    finish_restore_drill(){
      local status=$?
      trap - EXIT
      set +e
      cleanup_restore_resources || status=1
      exit "$status"
    }
    trap finish_restore_drill EXIT
    assert_restore_resource_absent container "$db"
    if [[ "$candidate_api_ready" == true ]]; then assert_restore_resource_absent container "$api_name"; fi
    assert_restore_resource_absent volume "$data"
    data_created=true
    podman volume create --label "$label=$suffix" "$data" >/dev/null
    [[ "$(podman volume inspect --format "{{index .Labels \"$label\"}}" "$data")" == "$suffix" ]] || die 'Could not verify isolated restore data volume'
    db_created=true
    resolve_pg_image
    podman run -d --name "$db" --label "$label=$suffix" --network none --security-opt no-new-privileges \
      -e POSTGRES_DB=codexia -e POSTGRES_HOST_AUTH_METHOD=trust -v "$data:/var/lib/postgresql" "$PG_IMAGE" >/dev/null
    [[ "$(podman inspect --format "{{index .Config.Labels \"$label\"}}" "$db")" == "$suffix" ]] || die 'Could not verify isolated restore container'
    # The official image starts a temporary Unix-socket-only server during
    # initdb. Socket pg_isready can succeed just before that server shuts
    # down. A real query over the container's loopback waits for the final
    # server without exposing a host port or joining any network.
    for attempt in $(seq 1 60); do
      if podman exec "$db" psql -X -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d codexia -c 'SELECT 1' >/dev/null 2>&1; then break; fi
      sleep 1
    done
    podman exec "$db" psql -X -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d codexia -c 'SELECT 1' >/dev/null || die 'Isolated DB not ready on final loopback listener'
    podman exec "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -d codexia -c 'CREATE ROLE codexia; CREATE ROLE codexia_admin; CREATE ROLE codexia_owner NOLOGIN NOINHERIT;' >/dev/null
    if [[ "$operation" == restic-drill ]]; then
      restic_command dump "$snapshot_id" /database.dump
    else
      age -d -i "$3" "$dir/database.dump.age"
    fi | podman exec -i "$db" pg_restore --exit-on-error --no-owner --no-privileges -U postgres -d codexia
    restored_database_hash="$(manifest_format="${fields[0]}" db_fingerprint "$db" postgres)" || die 'Could not retrieve restored database fingerprint'
    [[ "$restored_database_hash" == "${fields[1]}" ]] || die 'Restored database logical fingerprint mismatch'
    if [[ -n "$candidate" ]]; then
      verify_drill_candidate "$candidate" "$db" "$ledger"
      verify_drill_candidate_api "$candidate" "$db" "$api_name"
    fi
    cleanup_restore_resources
    trap - EXIT
    if [[ "$operation" == restic-drill ]]; then
      restic_require_identity
      [[ "$(restic_command cat snapshot "$snapshot_id")" == "$snapshot" ]] || die 'Restic snapshot changed during restore drill'
      printf 'Isolated restore verified: database fingerprint matches\n'
      printf 'Verified Restic repository ID: %s\nVerified Restic snapshot ID: %s\n' "$restic_repository_id" "$snapshot_id"
      printf 'Verified Restic dump sha256: %s\n' "$restic_dump_sha"
    else
      [[ "$(validate_artifact "$dir")" == "$artifact_hash" ]] || die 'Backup artifact changed during the restore drill'
      printf 'Isolated restore verified: database fingerprint matches\n'
      printf 'Verified checksum manifest sha256: %s\n' "$artifact_hash"
    fi
    printf 'Verified database logical sha256: %s\n' "${fields[1]}"
    if [[ -n "$ledger" ]]; then printf 'Isolated candidate ledger verified: %s\n' "$ledger"; fi
    if [[ "$candidate_api_ready" == true ]]; then printf 'Isolated candidate API readiness verified\n'; fi
    ;;
  restore)
    [[ $# == 19 && "$2" == /* && -d "$2" && ! -L "$2" && "$3" == /* && -f "$3" && ! -L "$3" && -r "$3" &&
       "$4" == --approved && "$5" == --operation-id && "$6" =~ ^[a-z0-9][a-z0-9-]{0,39}$ &&
       "$7" == --artifact-sha256 && "$8" =~ ^[a-f0-9]{64}$ && "$9" == --cluster-id && "${10}" =~ ^[1-9][0-9]{0,19}$ &&
       ( "${11}" == --quarantine-database-oid || "${11}" == --empty-database-oid ) && "${12}" =~ ^[1-9][0-9]{0,9}$ &&
       "${13}" == --writer-stopped-evidence-sha256 && "${14}" =~ ^[a-f0-9]{64}$ &&
       "${15}" == --discard-later-writes && "${16}" == --release-image && "${18}" == --release-ledger ]] ||
      die 'Usage: restore /absolute/backup /absolute/identity --approved --operation-id ID --artifact-sha256 HEX --cluster-id ID (--quarantine-database-oid|--empty-database-oid) OID --writer-stopped-evidence-sha256 HEX --discard-later-writes --release-image IMAGE@sha256:DIGEST --release-ledger sha256:DIGEST'
    operation_id="$6"; approved_hash="$8"; cluster_id="${10}"; writer_evidence="${14}"
    source_oid=''; target_oid=''
    if [[ "${11}" == --quarantine-database-oid ]]; then source_oid="${12}"; else target_oid="${12}"; fi
    release_image="${17}"; release_ledger="${19}"
    [[ "${CODEXIA_IMAGE_REPOSITORY:-}" =~ ^ghcr\.io/[a-z0-9][a-z0-9-]*/codexia-backend$ &&
       "${release_image%@*}" == "$CODEXIA_IMAGE_REPOSITORY" && "${release_image##*@}" =~ ^sha256:[a-f0-9]{64}$ &&
       "$release_ledger" =~ ^sha256:[a-f0-9]{64}$ ]] || die 'Use the digest-pinned acquiring release and its schema binding'
    identity_mode="$(stat -Lc '%a' -- "$3")"
    [[ ( "$identity_mode" == 400 || "$identity_mode" == 600 ) && "$(stat -Lc '%u' -- "$3")" == "$(id -u)" ]] ||
      die 'Recovery identity must be private and owned by the recovery user'
    backup_directory "$2" read
    restore_database "$(realpath -- "$2")" "$3"
    ;;
  *) die 'Use backup-locked, the explicitly approved drill, or the approved restore';;
esac
