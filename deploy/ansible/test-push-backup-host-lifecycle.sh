#!/usr/bin/env bash
# Sourced by the disposable app lifecycle. No external Tunnel or S3 credentials.
verify_private_backup_socket() (
  set -e
  local settings="$fixture_home/.config/codexia-backup"
  local runtime="$fixture_home/.local/share/codexia-backup/current"
  local socket_parent="$fixture_home/.local/share/codexia-backup-postgres"
  local image before after
  image="$(rootless_podman inspect --format '{{.Image}}' codexia-api)"
  # The socket is part of PostgreSQL's initial canonical Quadlet, not a backup-time upgrade.
  rootless test -S "$socket_parent/socket/.s.PGSQL.5432"
  rootless test ! -e "$fixture_home/.config/containers/systemd/codexia-db.container.d/10-backup-socket.conf"
  rootless install -d -m 0700 "$settings"
  rootless install -m 0600 /dev/null "$settings/executor.json"
  rootless tee "$settings/executor.json" >/dev/null <<JSON
{"privateKeyFiles":["$settings/sealing-private.pem"],"operatorCredential":{"origin":"https://backup.fixture.invalid","accessKeyId":"synthetic","secretAccessKey":"synthetic"}}
JSON
  test "$(rootless stat -c '%u:%a' "$settings/executor.json")" = "$fixture_uid:600"
  printf '%s\n' "$backup_recipient" | rootless tee "$settings/age-recipient.txt" >/dev/null
  rootless tee "$settings/policy.json" >/dev/null <<JSON
{"destinations":[{"provider":"s3-compatible","region":"us-east-1","endpoint":"https://backup.fixture.invalid","bucket":"codexia-fixture","prefix":"fixture","credentialModes":["operator-role"]}],
 "maintenanceWindows":[{"id":"fixture","timeZone":"UTC","daysOfWeek":[0,1,2,3,4,5,6],"start":"$(date -u +%H:%M)","durationMinutes":360}]}
JSON
  cat > "$tmp/backup-provision.yml" <<YAML
codexia_stage: base
codexia_backup_runtime_approved: true
codexia_backup_staging_directory: "$fixture_home/.local/state/codexia-backup-mount"
codexia_backup_secondary_independent_mount: "$fixture_home/.local/state/codexia-backup-mount"
YAML
  run_playbook "$tmp/backup-provision.yml" backup-provision
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]
  assert_fixture_management_continues
  before="$(rootless sha256sum "$settings/sealing-private.pem" "$settings/database.env")"
  before+=" $(rootless_podman inspect --format '{{.Id}}' codexia-api)"
  run_playbook "$tmp/backup-provision.yml" backup-provision-reapply
  after="$(rootless sha256sum "$settings/sealing-private.pem" "$settings/database.env")"
  after+=" $(rootless_podman inspect --format '{{.Id}}' codexia-api)"
  test "$before" = "$after"
  test "$(rootless_podman inspect --format '{{.Image}}' codexia-api)" = "$image"
  rootless_systemctl is-active --quiet codexia-backup-executor.service
  rootless_systemctl is-enabled --quiet codexia-backup-executor.service
  rootless_podman exec codexia-api sh -ec 'test -z "${CODEXIA_BACKUP_EXECUTOR_DATABASE_URL:-}" &&
    test ! -e /run/codexia-backup-postgresql && test -r "$CODEXIA_BACKUP_PUBLIC_KEY_FILE"'
  ! sudo -u nobody test -x "$socket_parent" || return 1
  verify_socket_client(){
    rootless "$runtime/bin/node" --env-file="$settings/database.env" --input-type=module - "$runtime/app" <<'SOCKET_NODE'
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {Client} = createRequire(createRequire(process.argv[2] + '/package.json').resolve('@codexia/api'))('pg');
const url = new URL(process.env.CODEXIA_BACKUP_EXECUTOR_DATABASE_URL);
async function query(connectionString, sql) {
  // A missing SCRAM password can reject connect() while the socket is still open.
  const client = new Client({connectionString, connectionTimeoutMillis: 4000});
  try {
    await client.connect();
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}
assert.deepEqual(await query(url.href, 'SELECT inet_client_addr() IS NULL AS socket'), [{socket:true}]);
await assert.rejects(query(url.href, 'CREATE TABLE codexia_backup.ungranted (id integer)'), {code:'42501'});
url.password = 'invalid';
await assert.rejects(query(url.href, 'SELECT 1'), {code:'28P01'});
url.password = '';
await assert.rejects(query(url.href, 'SELECT 1'));
SOCKET_NODE
  }
  local started
  started=$(monotonic_ms)
  verify_socket_client
  record_phase_timing private_socket_verify_before_restart "$started"
  local prior_container
  prior_container="$(rootless_podman inspect --format '{{.Id}}' codexia-api)"
  rootless_systemctl is-active --quiet codexia-api.service
  rootless_systemctl is-active --quiet codexia-backup-executor.service
  [[ "$(rootless_podman inspect --format '{{.Image}} {{.State.Health.Status}}' codexia-api)" == "$image healthy" ]]
  rootless sudo -n /usr/local/sbin/codexia-api-gate close
  started=$(monotonic_ms)
  rootless_systemctl stop codexia-backup-executor.service codexia-api.service
  [[ "$(rootless_systemctl show codexia-api.service -p ActiveState --value)" == inactive &&
     "$(rootless_systemctl show codexia-api.service -p Result --value)" == success &&
     "$(rootless_systemctl show codexia-backup-executor.service -p ActiveState --value)" == inactive ]]
  record_phase_timing private_socket_stop_api_executor "$started"
  started=$(monotonic_ms)
  rootless_systemctl restart codexia-db.service
  rootless timeout 60s podman wait --condition=healthy codexia-db >/dev/null
  record_phase_timing private_socket_recover_postgres "$started"
  started=$(monotonic_ms)
  verify_socket_client
  record_phase_timing private_socket_verify_after_restart "$started"
  # Earlier successful fixture starts consume the same three-start budget.
  # Clear the counter only for the healthy API we just stopped deliberately.
  rootless_systemctl reset-failed codexia-api.service
  started=$(monotonic_ms)
  rootless_systemctl start codexia-api.service codexia-backup-executor.service
  [[ "$(rootless_podman inspect --format '{{.Id}}' codexia-api)" != "$prior_container" &&
     "$(rootless_podman inspect --format '{{.Image}} {{.State.Health.Status}}' codexia-api)" == "$image healthy" ]]
  rootless_systemctl is-active --quiet codexia-backup-executor.service
  record_phase_timing private_socket_start_api_executor "$started"
  curl --noproxy '*' --fail --silent --show-error --max-time 3 http://127.0.0.1:18081/health/ready >/dev/null
  rootless sudo -n /usr/local/sbin/codexia-api-gate open
  assert_fixture_management_continues

)

# Fixture-only data setup; all backup decisions and receipts are produced by the packaged executor.
backup_fixture_query() {
  rootless_podman exec -i codexia-db sh -ec 'export PGPASSWORD="$(cat /run/secrets/admin-password)"
    exec psql -X -qAtw -v ON_ERROR_STOP=1 -U codexia_admin -d codexia "$@"' sh "$@"
}

activate_fixture_backup_destination() {
  backup_fixture_query <<'SQL'
BEGIN;
INSERT INTO codexia_backup.revisions (revision, destination)
SELECT revision, jsonb_build_object('provider', 's3-compatible', 'endpoint', 'https://backup.fixture.invalid',
  'region', 'us-east-1', 'bucket', 'codexia-fixture', 'prefix', 'fixture', 'credentialMode', 'operator-role',
  'addressing', 'path-style', 'schedule', 'disabled', 'offVmPolicy', protection)
FROM (VALUES (1, 'secondary'), (2, 'required')) AS fixture(revision, protection);
UPDATE codexia_backup.state SET draft_revision = 1, active_revision = 1, active_usable = true, active_health = 'ready';
COMMIT;
SQL
}

verify_backup_host_lifecycle(){
  local prior_key="$1" candidate_key="$2"
  local state="$fixture_home/.local/state/codexia-deploy"
  local runner="$fixture_home/.local/bin/codexia-backup-runner"
  local destination="$fixture_home/.local/state/codexia-backup-mount"
  local fault="$state/backup-fault-bin" before run_id code required_run started
  before="$(rootless sha256sum "$state/deployed-release.json")"
  run_id="$(cat /proc/sys/kernel/random/uuid)"
  rootless install -d -m 0700 "$fault"
  rootless_systemctl stop codexia-backup-executor.service
  backup_fixture_query -v run_id="$run_id" <<'SQL'
INSERT INTO codexia_backup.runs (id, request_id, kind, revision, maintenance_window_id)
VALUES (:'run_id', :'run_id', 'manual', 1, 'fixture');
SQL
  # A separate lock descriptor blocks the backup before quiescing the writer.
  code=0
  rootless flock -xn "$state/host.lock" "$runner" "$run_id" || code=$?
  [[ "$code" == 75 ]]
  [[ "$(backup_fixture_query -c "SELECT state FROM codexia_backup.runs WHERE id = '$run_id'")" == QUEUED ]]

  cat > "$tmp/backup-fault-systemctl" <<'SYSTEMCTL'
#!/bin/bash
/usr/bin/systemctl "$@"
status=$?
if [[ "$status" == 0 && "$*" == '--user stop codexia-api.service' ]] &&
   test -s /home/codexia/.local/state/codexia-deploy/backup-transaction; then
  kill -KILL "$PPID"
fi
exit "$status"
SYSTEMCTL
  sudo install -o codexia -g codexia -m 0755 "$tmp/backup-fault-systemctl" "$fault/systemctl"
  code=0
  rootless env PATH="$fault:$PATH" CODEXIA_BACKUP_DESTINATION="$destination" CODEXIA_BACKUP_AGE_RECIPIENT="$backup_recipient" \
    "$runner" "$run_id" || code=$?
  [[ "$code" == 137 ]]
  rootless test -s "$state/backup-transaction"
  if rootless_systemctl is-active --quiet codexia-api.service ||
     [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" != closed ]]; then
    echo 'Backup interruption did not leave the writer stopped and publication closed' >&2
    return 1
  fi
  assert_fixture_management_continues
  started=$(monotonic_ms)
  rootless "$runner" recover
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]
  assert_fixture_management_continues
  [[ "$(backup_fixture_query -c "SELECT state || ':' || reason_code FROM codexia_backup.runs WHERE id = '$run_id'")" == UNKNOWN:manual_interrupted ]]
  record_phase_timing interrupted_backup_api_recovery "$started"
  started=$(monotonic_ms)
  rootless_systemctl start codexia-backup-executor.service
  rootless test ! -e "$state/backup-transaction"
  record_phase_timing interrupted_backup_start_executor "$started"
  observe_runtime backup-interruption-recovery "$prior_key"

  backup_fixture_query -c "UPDATE codexia_backup.state SET active_revision = 2, active_usable = true, active_health = 'ready'"
  if run_deploy "$candidate_key" false '' deploy-required-off-vm-failure; then
    echo 'Candidate activation succeeded despite a required off-VM verification failure' >&2
    return 1
  fi
  grep -Fq 'Deployment transaction failed during off-VM backup admission' "$tmp/deploy-required-off-vm-failure.log"
  required_run="$(backup_fixture_query -c "SELECT source_sha || ' ' || image_digest || ' ' || candidate_source_sha || ' ' || candidate_image_digest
    FROM codexia_backup.runs WHERE revision = 2 AND kind = 'deploy' AND state IN ('UNKNOWN', 'FAILED')
    AND manifest_sha256 IS NOT NULL AND (evidence->>'offVmMethod') IS NULL")"
  [[ "$required_run" == "$(jq -r --arg prior "$prior_key" --arg next "$candidate_key" '
    [.candidates[$prior].identity.sourceSha, (.candidates[$prior].image | split("@")[1]),
     .candidates[$next].identity.sourceSha, (.candidates[$next].image | split("@")[1])] | join(" ")' "$evidence")" ]]
  backup_fixture_query -c "UPDATE codexia_backup.state SET active_revision = 1"
  rootless test ! -e "$state/deploy-transaction.json"
  [[ "$(rootless sudo -n /usr/local/sbin/codexia-api-gate status)" == open ]]
  assert_fixture_management_continues
  [[ "$(rootless sha256sum "$state/deployed-release.json")" == "$before" ]]
  observe_runtime required-off-vm-backup-failure "$prior_key"
  append_observation backup_host_lifecycle '{"hostLockContention":true,"sigkillRecoveredApiAndPublicationGate":true,"continuousManagement":true,"failedOffVmVerificationBlockedCandidate":true,"sourceAndCandidateIdentityBound":true}'

}

verify_s3_restore_lifecycle(){
  local candidate_key="$1" source_artifact="$2"
  local inputs="$tmp/s3-lifecycle-input" outputs="$tmp/s3-lifecycle-output"
  local drill="$fixture_home/.local/state/codexia-restore-fixture"
  local source_sha image ledger runtime_settings archive file digest receipt receipt_digest database_digest restore_receipt_digest
  local -a received
  read -r source_sha image ledger < <(node - "$evidence" "$candidate_key" <<'CANDIDATE'
const fs = require('node:fs');
const [path, key] = process.argv.slice(2);
const candidate = JSON.parse(fs.readFileSync(path, 'utf8')).candidates[key];
console.log(candidate.identity.sourceSha, candidate.image, candidate.identity.migrationFingerprint);
CANDIDATE
  )
  runtime_settings="$(rootless sed -n 's/^EnvironmentFile=//p' "$fixture_home/.config/containers/systemd/codexia-api.container")"
  mkdir -m 0700 "$inputs" "$outputs"
  archive="$inputs/$(basename -- "$source_artifact")"
  mkdir -m 0700 "$archive"
  for file in database.dump.age manifest.age SHA256SUMS; do
    rootless cat "$source_artifact/$file" > "$archive/$file"
  done
  digest="$(sha256sum "$archive/SHA256SUMS" | cut -d ' ' -f1)"
  if ! CODEXIA_S3_PREPARED_DIR="$tmp/s3-prepared" bash "$repo_root/deploy/backup/s3-fixture.sh" --transfer-only "$archive" "$source_sha" "$outputs" >"$tmp/s3-lifecycle-transfer.log" 2>&1; then
    redact_log "$tmp/s3-lifecycle-transfer.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/s3-lifecycle-transfer-bounded.log"
    echo 'S3 lifecycle transfer failed' >&2
    tail -30 "$RUNNER_TEMP/codexia-push-app-lifecycle/s3-lifecycle-transfer-bounded.log" >&2
    return 1
  fi
  echo 'S3 lifecycle transfer verified'
  mapfile -t received < <(find "$outputs" -mindepth 1 -maxdepth 1 -type d -name 'codexia-*' -print)
  [[ "${#received[@]}" == 1 ]]
  cmp -- "$archive/SHA256SUMS" "${received[0]}/SHA256SUMS"
  receipt="$outputs/receipt-${archive##*/codexia-}.json"
  [[ -f "$receipt" && ! -L "$receipt" && "$(stat -Lc '%a' -- "$receipt")" == 600 ]]
  jq -e --arg source "$source_sha" --arg digest "$digest" --arg backup "${archive##*/codexia-}" '
    .format == "codexia-backup-receipt/v1" and .sourceIdentity == $source and
    .backupId == $backup and .sha256sumsSha256 == $digest and
    (.objects | keys == ["SHA256SUMS", "database.dump.age", "manifest.age"])
  ' "$receipt" >/dev/null
  receipt_digest="$(sha256sum "$receipt" | cut -d ' ' -f1)"
  rootless install -d -m 0700 "$drill" "$drill/backup"
  for file in database.dump.age manifest.age SHA256SUMS; do
    sudo install -o codexia -g codexia -m 0600 "${received[0]}/$file" "$drill/backup/$file"
  done
  sudo install -o codexia -g codexia -m 0600 "$tmp/age-identity" "$drill/identity"
  sudo install -o codexia -g codexia -m 0600 "$tmp/auth-introspection-secret" "$drill/introspection-secret"
  sudo install -o codexia -g codexia -m 0600 "$tmp/auth-secret" "$drill/auth-secret"
  rootless tee "$drill/vars.yml" >/dev/null <<YAML
codexia_stage: restore-drill
codexia_restore_drill_approved: true
codexia_backup_directory: "$drill/backup"
codexia_recovery_identity_file: "$drill/identity"
codexia_restore_candidate_image: "$image"
codexia_restore_candidate_ledger: "$ledger"
codexia_restore_candidate_settings: "$runtime_settings"
codexia_restore_candidate_introspection_secret_file: "$drill/introspection-secret"
codexia_restore_candidate_auth_secret_file: "$drill/auth-secret"
codexia_restore_receipt_output_file: "$drill/restore-receipt.json"
YAML
  if ! rootless env CODEXIA_PUSH_STATE_DIR="$drill" ANSIBLE_STRATEGY=linear \
    ANSIBLE_LOCAL_TEMP="$drill/ansible-local" "$ANSIBLE_PLAYBOOK" -i localhost, -c local \
    "$repo_root/deploy/ansible/site.yml" --extra-vars "@$drill/vars.yml" >"$tmp/s3-lifecycle-drill.log" 2>&1; then
    redact_log "$tmp/s3-lifecycle-drill.log" "$RUNNER_TEMP/codexia-push-app-lifecycle/s3-lifecycle-drill-bounded.log"
    echo 'S3 lifecycle candidate restore failed' >&2
    tail -30 "$RUNNER_TEMP/codexia-push-app-lifecycle/s3-lifecycle-drill-bounded.log" >&2
    return 1
  fi
  [[ "$(rootless stat -Lc '%a' -- "$drill/restore-receipt.json")" == 600 ]]
  database_digest="$(rootless cat "$drill/restore-receipt.json" | jq -er \
    --arg manifest "$digest" --arg image "${image##*@}" --arg ledger "$ledger" '
    select(.format == "codexia-restore-receipt/v1" and .checksumManifestSha256 == $manifest and
      .readyImageDigest == $image and .verifiedLedger == $ledger)
    | .databaseLogicalSha256 | select(test("^[a-f0-9]{64}$"))
  ')"
  restore_receipt_digest="$(rootless sha256sum "$drill/restore-receipt.json" | cut -d ' ' -f1)"
  echo 'S3 lifecycle candidate restore and API readiness verified'
  rootless rm -r -- "$drill"
  append_observation s3_restore_lifecycle "$(node -e '
    const [sourceSha, image, ledger, manifestSha256, databaseSha256, transferReceiptSha256, restoreReceiptSha256] = process.argv.slice(1);
    console.log(JSON.stringify({sourceSha, image, ledger, manifestSha256, provider: "Silo",
      backupFormat: "codexia-backup/v3", databaseSha256, transferReceiptSha256, restoreReceiptSha256, apiReady: true, physicalIndependence: "NOT_PROVEN_BY_CI_FIXTURE"}));
  ' "$source_sha" "$image" "$ledger" "$digest" "$database_digest" "$receipt_digest" "$restore_receipt_digest")"
}
