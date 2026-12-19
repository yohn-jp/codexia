#!/usr/bin/env bash
# Invoked by auth-runtime for approved first installation, or explicitly by an operator.
set -Eeuo pipefail
umask 077

die() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# -ge 2 && $# -le 5 ]] || die 'An explicit owner setup operation and reviewed Full image are required'
operation="$1"
image="$2"
image_repository="${CODEXIA_IMAGE_REPOSITORY:-}"
reviewed_image() {
  [[ "$image_repository" =~ ^ghcr\.io/[a-z0-9-]+/codexia-backend$ &&
     "$1" == "$image_repository@"* && "${1#*@}" =~ ^sha256:[a-f0-9]{64}$ ]]
}
repository="${CODEXIA_TARGET_REPOSITORY:-}"
repository_id="${CODEXIA_TARGET_REPOSITORY_ID:-}"
owner_id="${CODEXIA_TARGET_OWNER_ID:-}"
[[ "$repository" =~ ^[A-Za-z0-9-]+/codexia$ && "$repository_id" =~ ^[1-9][0-9]*$ && "$owner_id" =~ ^[1-9][0-9]*$ ]] ||
  die 'Reviewed deployment repository identity is required'
reviewed_image "$image" || die 'A reviewed immutable Full image is required'
config_dir="$HOME/.config/codexia-auth"
state_dir="$HOME/.local/state/codexia-deploy"
unit_dir="$HOME/.config/containers/systemd"
unit="$unit_dir/codexia-api.container"
setup_unit="$config_dir/owner-setup.container"
marker="$state_dir/owner-setup.installation"
intent="$state_dir/owner-setup.intent"
promoted="$state_dir/owner-setup.promoted"
runtime="$config_dir/runtime.env"

if [[ -e "$state_dir/host.lock" || -L "$state_dir/host.lock" ]]; then
  [[ -f "$state_dir/host.lock" && ! -L "$state_dir/host.lock" && -O "$state_dir/host.lock" ]] ||
    die 'The canonical deployment host lock is unsafe'
  exec 9<>"$state_dir/host.lock"
elif [[ $# == 5 ]]; then
  die 'The canonical deployment host lock is missing'
else
  exec 9>"$state_dir/host.lock"
fi
if [[ -n "${CODEXIA_HOST_LOCK_HOLDER_PID:-}" ]]; then
  # The common engine owns the lock through its own open file description; a second flock would always conflict with it.
  [[ "${CODEXIA_HOST_LOCK_VERIFIER:-}" == /* ]] &&
    python3 "$CODEXIA_HOST_LOCK_VERIFIER" "$state_dir/host.lock" "$CODEXIA_HOST_LOCK_HOLDER_PID" >/dev/null ||
    die 'The common engine host lock is not held as declared'
else
  flock --exclusive --nonblock 9 || die 'Another Codexia operation holds the deployment host lock'
fi
if [[ -v CODEXIA_OWNER_SETUP_EXPECTED_SECRET_SET_SHA256 ]]; then
  "$HOME/.local/bin/codexia-preflight-observe" verify-secret-identities "$CODEXIA_OWNER_SETUP_EXPECTED_SECRET_SET_SHA256" 9>&9 ||
    die 'Podman credential identities changed after approval'
fi
present() { [[ -e "$1" || -L "$1" ]]; }
private_file() { [[ -f "$1" && ! -L "$1" && -O "$1" && "$(stat -c %a -- "$1")" == 600 ]]; }
for journal in {deployed-release,deploy-transaction,cutover-transaction}.json; do
  if present "$state_dir/$journal"; then die 'Owner setup requires a pre-activation deployment'; fi
done
private_file "$runtime" && private_file "$setup_unit" ||
  die 'Protected owner setup inputs are missing'
grep -Fxq "Image=$image" "$setup_unit" || die 'The reviewed Full image does not match the staged setup'

# The protected controller supplies these from the verified frontend proof.
expected_origin="${CODEXIA_OWNER_SETUP_EXPECTED_ORIGIN:-}"
expected_ios_client="${CODEXIA_OWNER_SETUP_EXPECTED_IOS_CLIENT_ID:-}"
if [[ -n "$expected_origin$expected_ios_client" ]]; then
  origin="$(sed -n 's/^CODEXIA_PUBLIC_ORIGIN=//p' "$runtime")"
  clients="$(sed -n 's/^CODEXIA_OAUTH_OWNER_CLIENT_IDS=//p' "$runtime")"
  [[ -n "$expected_origin" && "$origin" == "$expected_origin" &&
     -n "$expected_ios_client" && ! "$clients" =~ [[:cntrl:]] && "$clients" == "$expected_ios_client" ]] ||
    die 'Staged owner setup origin or iOS client differs from the certified deployment'
fi

run_image() {
  local input=()
  if [[ "${2:-}" == --issue-new-approved || "${2:-}" == --replace-explicitly-approved ]]; then input=(-i); fi
  podman run --rm "${input[@]}" --pull=missing --read-only --network codexia-data \
    --secret=codexia-auth-database-url,type=env,target=CODEXIA_AUTH_DATABASE_URL \
    --secret=codexia-auth-secret,type=env,target=CODEXIA_AUTH_SECRET \
    --secret=codexia-oauth-introspection-client-secret,type=env,target=CODEXIA_OAUTH_INTROSPECTION_CLIENT_SECRET \
    --env-file "$runtime" --env CODEXIA_AUTH_MODE=setup-only \
    --entrypoint=node "$image" "$@"
}

operator_script=/app/node_modules/@codexia/api/dist/owner-setup-operator.js

admin_password="$(podman secret inspect --showsecret --format '{{.SecretData}}' codexia-postgres-admin-password)" ||
  die 'Unable to read the installed database administrator credential'
[[ "$admin_password" =~ ^[a-fA-F0-9]{64}$ ]] || die 'Invalid database administrator credential'
read_database() {
  PGPASSWORD="$admin_password" PGOPTIONS="-c default_transaction_read_only=on" \
    psql -X -qAtw -v ON_ERROR_STOP=1 \
      -h "$HOME/.local/share/codexia-backup-postgres/socket" -U codexia_admin -d codexia -c "$1"
}

# This is the same grant identity used by lifecycle Preflight. It discloses
# neither the grant key nor its database digest.
grant_binding_expression="encode(sha256(convert_to(json_build_array(grant_id, extract(epoch FROM expires_at))::text,'UTF8')),'hex')"

live_grant_binding() {
  read_database "SELECT $grant_binding_expression
    FROM codexia_auth.owner_setup WHERE id='first-owner' AND grant_id IS NOT NULL
      AND expires_at > now() AND consumed_at IS NULL AND owner_id IS NULL"
}

assert_empty_auth_resume() {
  local expected_database="$1" fingerprint="$2"
  "$HOME/.local/bin/codexia-auth-runtime-bootstrap" verify-empty-auth-resume-held \
    "$state_dir/host.lock" "$image" "$expected_database" "$fingerprint" 9>&9 >/dev/null ||
    die 'The locked empty-auth checkpoint changed before owner setup'
}

database="$(read_database 'SELECT system_identifier || chr(58) || (SELECT oid FROM pg_database WHERE datname=current_database()) FROM pg_control_system()')"
[[ "$database" =~ ^[1-9][0-9]{0,19}:[1-9][0-9]{0,9}$ ]] ||
  die 'Could not verify PostgreSQL cluster and database identity'

assert_intent() {
  private_file "$intent" && [[ "$(cat -- "$intent")" == "$repository:$repository_id:$owner_id:$database:$image" ]] ||
    die 'The approved fresh installation does not match the current database and reviewed Full image'
}

assert_installation() {
  private_file "$marker" || die 'This VM has no approved initial setup record'
  [[ "$(cat -- "$marker")" == "${database%%:*}" ]] ||
    die 'Owner setup cannot be adopted on a replacement PostgreSQL cluster'
  assert_intent
}

assert_approved_checkpoint() {
  [[ -v CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT ]] || return 0
  ! present "$promoted" || die 'The owner setup checkpoint changed after approval'

  local setup_marker=false grant settings='' observed
  if present "$marker"; then setup_marker=true; fi
  grant="$(read_database "SELECT CASE WHEN grant_id IS NOT NULL
    THEN $grant_binding_expression END
    FROM (SELECT 1) seed LEFT JOIN codexia_auth.owner_setup ON id='first-owner'")"
  if grep -q '^CODEXIA_OAUTH_OWNER_SUBJECT=' "$runtime"; then
    settings="$(sha256sum -- "$runtime")"
    settings="${settings%% *}"
  fi
  observed="$(jq -cn --argjson marker "$setup_marker" \
    --arg grant "$grant" --arg settings "$settings" '{
      setupMarkerPresent: $marker,
      grantBindingSha256: (if $grant == "" then null else $grant end),
      settingsSha256: (if $settings == "" then null else $settings end)
    }')"
  jq -e --argjson observed "$observed" '. == $observed' <<<"$CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT" >/dev/null 2>&1 ||
    die 'The owner setup checkpoint changed after approval'
}

assert_setup_unit_or_clean() {
  if present "$unit"; then
    private_file "$unit" && cmp -s "$setup_unit" "$unit" || die 'The active API unit differs from the approved setup unit'
  else
    "$HOME/.local/bin/codexia-require-clean-api-target"
  fi
}

gate_control() {
  sudo -n /usr/local/sbin/codexia-api-gate "$@"
}

assert_publication_gate_closed() {
  [[ "$(gate_control status)" == closed ]] || die 'This owner setup operation requires a closed product publication gate'
}

assert_management_connector_ready() {
  [[ "$(systemctl is-active codexia-cloudflared.service)" == active ]] ||
    die 'Owner setup requires the independent host Cloudflare connector'
  curl --noproxy '*' --fail --silent --show-error --max-time 3 http://127.0.0.1:2000/ready >/dev/null ||
    die 'Owner setup requires the ready host Cloudflare connector'
}

open_publication_gate() {
  assert_management_connector_ready
  gate_control open && [[ "$(gate_control status)" == open ]] || {
    gate_control close >/dev/null 2>&1 || true
    die 'The owner setup API did not open the verified product publication gate'
  }
}

close_publication_gate() {
  gate_control close && [[ "$(gate_control status)" == closed ]] ||
    die 'Could not close and verify the product publication gate'
}

verify_setup_api() {
  timeout 30s podman exec codexia-api node --input-type=module -e '
    import { setTimeout as delay } from "node:timers/promises";
    import { get as request } from "node:http";
    const get = path => new Promise((resolve, reject) => {
      request({ socketPath: "/run/codexia/api.sock", path, signal: AbortSignal.timeout(1500) }, response => {
        resolve(new Response(response, {status: response.statusCode}));
      }).on("error", reject);
    });
    let ready = false;
    for (let attempt = 0; attempt < 15 && !ready; attempt++) {
      try {
        const response = await get("/health/ready");
        ready = response.ok && (await response.json()).ok === true;
      } catch { /* The Quadlet may still be starting. */ }
      if (!ready) await delay(500);
    }
    if (!ready) process.exit(1);
    const setup = await get("/api/auth/codexia/setup/status");
    const allowed = process.argv[1] === "--pending" ? ["setup-pending"] : ["setup-pending", "owner-enrolled"];
    if (!setup.ok || !allowed.includes((await setup.json()).state)) process.exit(1);
    for (const path of ["/api/session", "/api/auth/oauth2/authorize", "/mcp"]) {
      const response = await get(path);
      if (response.status !== 403 || (await response.json()).code !== "SETUP_ONLY") process.exit(1);
    }
  ' -- "${1:-}" >/dev/null 2>&1
}

write_marker() {
  local temporary
  temporary="$(mktemp "$state_dir/.owner-setup.XXXXXX")"
  printf '%s\n' "$2" >"$temporary"
  mv -fT -- "$temporary" "$1"
  sync -f -- "$state_dir"
}

store_grant() {
  [[ "${CODEXIA_OWNER_SETUP_DIGEST:-}" =~ ^[a-f0-9]{64}$ ]] || die 'Approved enrollment digest required'
  printf '%s' "$CODEXIA_OWNER_SETUP_DIGEST" | run_image "$operator_script" "$@" >/dev/null ||
    die 'Grant issuance failed. Inspect before independently approving reissue'
  [[ "$(live_grant_binding)" =~ ^[a-f0-9]{64}$ ]] || die 'Issued grant is unavailable'
}

case "$operation" in
  --initialize)
    [[ ( $# == 2 || ( $# == 5 && "$3" == --resume-bootstrap ) ) ]] && ! present "$promoted" ||
      die 'Owner setup initialization requires an unprepared installation'
    if [[ $# == 5 ]] && present "$marker"; then
      die 'An empty-auth resume cannot reuse a completed owner setup marker'
    fi
    if present "$marker"; then
      assert_installation
    else
      assert_intent
      # Both admitted R4 checkpoints must have reached the same empty schema.
      if [[ $# == 5 ]]; then
        assert_empty_auth_resume "$4" "$5"
      else
        assert_empty_auth_resume "$database" candidate
      fi
      run_image /app/node_modules/@codexia/api/dist/migrate-auth.js --apply
      run_image "$operator_script" --describe >/dev/null
      write_marker "$marker" "${database%%:*}"
    fi
    ;;
  --converge)
    [[ $# == 3 && ( "$3" == NEW_APPROVED || "$3" == OBSERVE_ONLY ) ]] && ! present "$promoted" ||
      die 'Owner setup convergence requires an approved fresh or existing setup installation'
    assert_approved_checkpoint
    assert_setup_unit_or_clean
    if present "$marker"; then
      assert_installation
    else
      assert_intent
    fi
    description="$(run_image "$operator_script" --describe)"
    state="$(jq -er .state <<<"$description")"
    case "$state" in
      BLOCKED)
        [[ "$3" == NEW_APPROVED ]] &&
          jq -e '.grantId == null' <<<"$description" >/dev/null ||
          die 'The current database has no issued setup grant'
        assert_intent
        if ! present "$marker"; then write_marker "$marker" "${database%%:*}"; fi
        store_grant --issue-new-approved
        ;;
      SETUP_PENDING)
        assert_installation
        grant="$(live_grant_binding)"
        [[ "$grant" =~ ^[a-f0-9]{64}$ ]] ||
          die 'Existing owner grant is expired or unavailable. Inspect before independently approving reissue'
        [[ "$3" == OBSERVE_ONLY ]] || die 'Grant already issued. Reissue requires separate approval'
        ;;
      OWNER_ENROLLED) die 'The owner is already enrolled. Run activation preparation' ;;
      *) die 'Owner setup returned an unrecognized state' ;;
    esac
    if ! present "$unit"; then
      staged_unit="$(mktemp "$unit_dir/.codexia-owner-setup.XXXXXX")"
      install -m 0600 "$setup_unit" "$staged_unit"
      mv -fT -- "$staged_unit" "$unit"
    fi
    systemctl --user daemon-reload
    systemctl --user start codexia-api.service
    if ! verify_setup_api; then
      close_publication_gate
      systemctl --user stop codexia-api.service
      die 'The setup-only API did not prove readiness and disabled application routes'
    fi
    curl --noproxy '*' --fail --silent --show-error --max-time 3 --unix-socket /var/lib/codexia-origin/api.sock http://localhost/health/ready >/dev/null || {
      close_publication_gate
      systemctl --user stop codexia-api.service
      die 'The setup-only API is not ready at its private Unix socket'
    }
    open_publication_gate
    printf '%s\n' 'Setup-only API is published through the verified gate. Check the approved browser origin before showing the grant.'
    ;;
  --inspect)
    [[ $# == 2 ]] && ! present "$promoted" || die 'The setup operation is closed'
    assert_installation
    run_image "$operator_script" --describe
    ;;
  --replace-explicitly-approved)
    [[ $# == 3 && "$3" =~ ^[a-f0-9-]{36}$ ]] && ! present "$promoted" ||
      die 'Explicit replacement requires the previous grant ID'
    assert_installation
    assert_setup_unit_or_clean
    [[ -t 0 && -t 1 && /proc/self/fd/0 -ef /proc/self/fd/1 ]] ||
      die 'Reissue requires the same interactive management terminal'
    description="$(run_image "$operator_script" --describe)"
    jq -e --arg id "$3" '.state == "SETUP_PENDING" and .grantId == $id' <<<"$description" >/dev/null ||
      die 'The selected grant is no longer pending'
    printf '対象 %s / %s / %s\n登録キーを失効して再発行するには grant ID %s を入力してください: ' "$repository" "$database" "$image" "$3"
    read -r approval
    [[ "$approval" == "$3" ]] || die 'Reissue not approved'
    set +x
    set +a
    unset key
    key="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
    CODEXIA_OWNER_SETUP_DIGEST="$(printf '%s' "$key" | sha256sum | cut -d' ' -f1)"
    store_grant --replace-explicitly-approved "$3"
    printf '登録キー（一度だけ表示）\n%s\n' "$key"
    unset key
    ;;
  --prepare-activation)
    [[ $# == 2 ]] || die 'Activation preparation requires the reviewed Full image'
    assert_installation
    assert_approved_checkpoint
    if present "$promoted"; then
      private_file "$promoted" || die 'Owner activation preparation evidence is not a private regular file'
      "$HOME/.local/bin/codexia-require-clean-api-target"
      assert_publication_gate_closed
      run_image /app/node_modules/@codexia/api/dist/verify-auth-clients.js
      exit 0
    fi
    if present "$unit"; then
      assert_setup_unit_or_clean
    else
      # A previous attempt may have removed the unit just before reloading.
      systemctl --user daemon-reload
      "$HOME/.local/bin/codexia-require-clean-api-target"
      assert_publication_gate_closed
    fi
    # An interrupted atomic runtime promotion already has the derived subject.
    # The normal read-only verifier binds it to the enrolled owner and clients.
    if grep -q '^CODEXIA_OAUTH_OWNER_SUBJECT=' "$runtime"; then
      ! present "$unit" || die 'Prepared owner settings coexist with a setup unit'
      run_image /app/node_modules/@codexia/api/dist/verify-auth-clients.js
    else
      owner="$(run_image "$operator_script" --prepare-activation)"
      [[ "$owner" =~ ^[a-f0-9-]{36}$ ]] || die 'Could not verify the enrolled owner and approved OAuth clients'
      if present "$unit"; then
        close_publication_gate
        systemctl --user stop codexia-api.service
        rm -f -- "$unit"
        systemctl --user daemon-reload
      fi
      "$HOME/.local/bin/codexia-require-clean-api-target"
      assert_publication_gate_closed
      settings="$(mktemp "$config_dir/.runtime.XXXXXX")"
      cat -- "$runtime" >"$settings"
      printf 'CODEXIA_OAUTH_OWNER_SUBJECT=%s\n' "$owner" >>"$settings"
      mv -fT -- "$settings" "$runtime"
      sync -f -- "$config_dir"
    fi
    write_marker "$promoted" 'activation-ready'
    printf '%s\n' 'Owner and OAuth clients verified. Awaiting the separately approved protected first deployment.'
    ;;
  *) die 'Unknown owner setup operation' ;;
esac
