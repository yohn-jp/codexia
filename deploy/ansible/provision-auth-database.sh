#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

die(){ printf '%s\n' "$1" >&2; exit 1; }
[[ $# -ge 2 && $# -le 8 ]] || die 'An auth bootstrap operation and its protected inputs are required'
operation="$1"
lock_file="$2"
image="${3:-}"
image_repository="${CODEXIA_IMAGE_REPOSITORY:-}"
reviewed_image() {
  [[ "$image_repository" =~ ^ghcr\.io/[a-z0-9-]+/codexia-backend$ &&
     "$1" == "$image_repository@"* && "${1#*@}" =~ ^sha256:[a-f0-9]{64}$ ]]
}
[[ "$lock_file" == /* && ! "$lock_file" =~ [[:cntrl:]] ]] || die 'Invalid auth bootstrap lock path'
[[ "$lock_file" == "$HOME/.local/state/codexia-deploy/host.lock" ]] || die 'Auth bootstrap requires the canonical host lock'
if [[ -e "$lock_file" || -L "$lock_file" ]]; then
  [[ -f "$lock_file" && ! -L "$lock_file" && -O "$lock_file" ]] ||
    die 'The canonical deployment host lock is unsafe'
elif [[ "$operation" != inspect ]]; then
  die 'The canonical deployment host lock is missing'
fi
repository="${CODEXIA_TARGET_REPOSITORY:-}"
repository_id="${CODEXIA_TARGET_REPOSITORY_ID:-}"
owner_id="${CODEXIA_TARGET_OWNER_ID:-}"
if [[ -n "$image" ]]; then
  [[ "$repository" =~ ^[A-Za-z0-9-]+/codexia$ && "$repository_id" =~ ^[1-9][0-9]*$ && "$owner_id" =~ ^[1-9][0-9]*$ ]] ||
    die 'Reviewed deployment repository identity is required'
fi
case "$operation" in
  inspect|verify|verify-permissions) [[ $# == 2 ]] || die 'Unexpected auth bootstrap argument' ;;
  initialize-application)
    reviewed_image "$image" && [[
       ( $# == 3 || ( $# == 4 && "$4" == OWNER_SETUP ) ) ]] ||
      die 'Application initialization requires a reviewed immutable Full image' ;;
  rebind-prepared)
    reviewed_image "$image" && reviewed_image "${4:-}" &&
      [[ $# == 8 && "$8" =~ ^[a-f0-9]{64}$ && ( "$7" == pending || "$7" == auth-absent || "$7" == empty-auth-schema || "$7" == pending-issued || "$7" == unprepared || "$7" == ready ) && "$4" != "$image" && "$5" =~ ^[1-9][0-9]{0,19}:[1-9][0-9]{0,9}$ && "$6" =~ ^sha256:[a-f0-9]{64}$ &&
          -n "${CODEXIA_HOST_LOCK_HOLDER_PID:-}" ]] ||
      die 'Prepared image rebinding needs the approved old/new images, DB, schema and caller-held lock' ;;
  plan-maintenance)
    reviewed_image "$image" && reviewed_image "${4:-}" &&
      [[ $# == 4 || ( $# == 7 && "$5" =~ ^sha256:[a-f0-9]{64}$ && "$6" =~ ^sha256:[a-f0-9]{64}$ ) ]] &&
      { [[ $# == 4 ]] || reviewed_image "$7"; } ||
      die 'Maintenance planning requires the reviewed candidate and prior Full images' ;;
  apply-maintenance)
    reviewed_image "$image" && reviewed_image "${4:-}" && [[ "${5:-}" =~ ^sha256:[a-f0-9]{64}$ ]] &&
      [[ $# == 5 || ( $# == 8 && "$6" =~ ^sha256:[a-f0-9]{64}$ && "$7" =~ ^sha256:[a-f0-9]{64}$ ) ]] &&
      { [[ $# == 5 ]] || reviewed_image "$8"; } ||
      die 'Maintenance requires the reviewed candidate and prior Full images and the approved migration digest' ;;
  schema-receipt)
    reviewed_image "$image" && [[ $# == 3 ]] || die 'Reading the schema receipt requires a reviewed immutable Full image' ;;
  verify-bootstrap-resume|converge)
    [[ "$operation" == converge && $# == 2 ]] ||
      { reviewed_image "$image" &&
        [[ ( $# == 5 || ( $# == 6 && "$6" == empty-auth-schema ) ) &&
           "$4" =~ ^[1-9][0-9]{0,19}:[1-9][0-9]{0,9}$ && "$5" =~ ^sha256:[a-f0-9]{64}$ ]]; } ||
      die 'Bootstrap resumption requires the approved database, Full image and migration fingerprint' ;;
  verify-empty-auth-resume-held)
    reviewed_image "$image" && [[ $# == 5 &&
       "$4" =~ ^[1-9][0-9]{0,19}:[1-9][0-9]{0,9}$ &&
       ( "$5" == candidate || "$5" =~ ^sha256:[a-f0-9]{64}$ ) ]] ||
      die 'Empty-auth resumption requires the approved database, Full image and migration fingerprint' ;;
  *) die 'Invalid auth bootstrap operation' ;;
esac

if [[ "$operation" == verify-empty-auth-resume-held ]]; then
  [[ -e /proc/self/fd/9 && "$(readlink -- /proc/self/fd/9)" == "$lock_file" ]] ||
    die 'Empty-auth validation requires the caller-held deployment host lock'
  if [[ -n "${CODEXIA_HOST_LOCK_HOLDER_PID:-}" ]]; then
    [[ "${CODEXIA_HOST_LOCK_VERIFIER:-}" == /* ]] &&
      python3 "$CODEXIA_HOST_LOCK_VERIFIER" "$lock_file" "$CODEXIA_HOST_LOCK_HOLDER_PID" >/dev/null ||
      die 'The common engine host lock is not held as declared'
  else
    flock --exclusive --nonblock 9 || die 'The caller no longer holds the deployment host lock'
  fi
else
  if [[ "$operation" == inspect && ! -e "$lock_file" && ! -L "$lock_file" ]]; then
    exec 9>"$lock_file"
  elif [[ ! -e /proc/self/fd/9 || "$(readlink -- /proc/self/fd/9)" != "$lock_file" ]]; then
    # Preserve the caller's locked open-file description; reopening FD 9 deadlocks nested schema checks.
    exec 9<>"$lock_file"
  fi
  if [[ -n "${CODEXIA_HOST_LOCK_HOLDER_PID:-}" ]]; then
    # The common engine already holds the lock; verify that holder instead of deadlocking on a second flock.
    [[ "${CODEXIA_HOST_LOCK_VERIFIER:-}" == /* ]] &&
      python3 "$CODEXIA_HOST_LOCK_VERIFIER" "$lock_file" "$CODEXIA_HOST_LOCK_HOLDER_PID" >/dev/null ||
      die 'The common engine host lock is not held as declared'
  else
    flock --exclusive --nonblock 9 || die 'Another Codexia deployment or backup holds the host lock'
  fi
fi

require_clean_auth_database_target(){
  if [[ "${CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR:-0}" == 1 ]]; then
    # Only the private R4 database commands call this helper. The common engine holder was verified above.
    [[ -n "${CODEXIA_HOST_LOCK_HOLDER_PID:-}" ]] || die 'Private Auth staging requires the common engine host lock'
    "$HOME/.local/bin/codexia-require-clean-api-target" --private-auth-before-connector
  else
    "$HOME/.local/bin/codexia-require-clean-api-target"
  fi
}

read_auth_password(){
  case "${CODEXIA_AUTH_PASSWORD_SOURCE:-stdin}" in
    stdin) IFS= read -r auth_password_b64 || die 'Auth password input is missing' ;;
    podman) auth_password_b64="$("$HOME/.local/bin/codexia-bootstrap-secrets" auth-password)" || die 'Cannot read the installed Auth database credential' ;;
    *) die 'Unknown Auth database credential source' ;;
  esac
  [[ "$auth_password_b64" =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || die 'Auth password input is invalid'
  auth_password="$(printf '%s' "$auth_password_b64" | base64 --decode)" || die 'Auth password input is invalid'
  [[ -n "$auth_password" && ! "$auth_password" =~ [[:cntrl:]] ]] || die 'Auth password input is invalid'
}

db_socket="$HOME/.local/share/codexia-backup-postgres/socket"
admin_password=''
admin_psql(){
  [[ -S "$db_socket/.s.PGSQL.5432" ]] || die 'Canonical PostgreSQL host Unix socket is unavailable'
  if [[ -z "$admin_password" ]]; then
    admin_password="$(podman secret inspect --showsecret --format '{{.SecretData}}' codexia-postgres-admin-password)" ||
      die 'Cannot read the existing PostgreSQL administrator secret'
    [[ "$admin_password" =~ ^[a-fA-F0-9]{64}$ ]] || die 'Invalid PostgreSQL administrator secret'
  fi
  PGPASSWORD="$admin_password" psql -X -qAtw -v ON_ERROR_STOP=1 -h "$db_socket" -U codexia_admin -d codexia
}

# A certified release (installed or interrupted) is read only from its own image: declarations, migration steps and whether the
# database still carries the Better Auth catalog that release requires.
installed_release(){
  podman run --rm --pull=missing --network codexia-data \
    --secret=codexia-postgres-admin-password,type=mount,target=/run/secrets/admin-password \
    --entrypoint=node "$1" --input-type=module -e '
      import { readdirSync, readFileSync, realpathSync } from "node:fs";
      import { createRequire } from "node:module";
      const auth = "/app/node_modules/@codexia/api/dist/auth-schema.js";
      const { verifyAuthSchema } = await import(auth);
      // pg is a dependency of the API package only, so it resolves from the package real path, not from its link.
      const { Pool } = createRequire(realpathSync(auth))("pg");
      const password = readFileSync("/run/secrets/admin-password", "utf8").trim();
      if (!/^[a-fA-F0-9]{64}$/.test(password)) throw new Error("Database administrator secret is invalid");
      const pool = new Pool({ connectionString: `postgres://codexia_admin:${password}@codexia-db:5432/codexia`, options: "-c search_path=codexia_auth" });
      let authCatalog;
      try {
        authCatalog = await verifyAuthSchema(pool).then(() => true, () => false);
      } finally {
        await pool.end();
      }
      const directory = new URL("../schema/", new URL(import.meta.resolve("@codexia/persistence-postgres")));
      const files = {};
      for (const name of readdirSync(directory, { recursive: true })) {
        if (/^([a-z_]+\.sql|pgschema\.toml|migrations\/(steps\.json|[a-z0-9-]+(\.auth)?\.sql))$/.test(name)) {
          files[name] = readFileSync(new URL(name, directory)).toString("base64");
        }
      }
      console.log(JSON.stringify({ files, authCatalog }));
    '
}

application_schema(){
  podman run --rm -i --pull=missing --network codexia-data \
    --secret=codexia-postgres-app-password,type=mount,target=/run/secrets/app-password \
    --secret=codexia-postgres-admin-password,type=mount,target=/run/secrets/admin-password \
    --entrypoint=node "$image" --input-type=module -e '
      import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
      import { createRequire } from "node:module";
      // The same script runs in the installed release too (receipt and first initialization), which may predate the
      // migration functions: a namespace import binds them only where they are called.
      import * as schema from "@codexia/persistence-postgres";
      const identity = JSON.parse(readFileSync("/app/update-identity.json", "utf8"));
      if (identity.format !== "codexia-backend-identity/v1" || identity.profile !== "full") {
        throw new Error("Application initialization requires a packaged Full image");
      }
      const password = readFileSync("/run/secrets/app-password", "utf8").trim();
      if (!/^[a-fA-F0-9]{64}$/.test(password)) throw new Error("Database application secret is invalid");
      const connection = `postgres://codexia:${password}@codexia-db:5432/codexia`;
      const [operation, fingerprint, ...rest] = process.argv.slice(1);
      const adminConnection = () => {
        const adminPassword = readFileSync("/run/secrets/admin-password", "utf8").trim();
        if (!/^[a-fA-F0-9]{64}$/.test(adminPassword)) throw new Error("Database administrator secret is invalid");
        return `postgres://codexia_admin:${adminPassword}@codexia-db:5432/codexia`;
      };
      // Certified releases arrive on stdin exactly as their own images carry them, one per line: the installed one, and
      // the interrupted one when a held migration is resumed.
      const certifiedReleases = () => readFileSync(0, "utf8").split("\n").filter(Boolean).map(line => {
        const { files, authCatalog } = JSON.parse(line);
        const directory = mkdtempSync("/tmp/codexia-release-");
        mkdirSync(`${directory}/migrations`);
        for (const [name, content] of Object.entries(files)) {
          if (!/^([a-z_]+\.sql|pgschema\.toml|migrations\/(steps\.json|[a-z0-9-]+(\.auth)?\.sql))$/.test(name)) {
            throw new Error("Unexpected certified release file");
          }
          writeFileSync(`${directory}/${name}`, Buffer.from(content, "base64"));
        }
        return { directory, authCatalog };
      });
      const requireAuthCatalog = (release, name) => async () => {
        if (!release.authCatalog) throw new Error(`The Better Auth catalog differs from the ${name} release`);
      };
      // The interrupted migration the deployment journal records, when one is being resumed.
      const held = (release, fingerprint, stepsDigest) => (fingerprint ? { held: {
        fingerprint, stepsDigest, directory: release.directory, verify: requireAuthCatalog(release, "interrupted"),
      } } : {});
      if (operation === "plan") {
        // Read-only for the database: resolve the steps the candidate adds and prove the database is where they start.
        const [installed, interrupted] = certifiedReleases();
        const migration = await schema.planPostgresMigration(adminConnection(), {
          ownerRole: "codexia_owner",
          installedDirectory: installed.directory,
          ...held(interrupted, fingerprint, rest[0]),
          verifyInstalled: requireAuthCatalog(installed, "installed"),
        });
        if (migration.target !== identity.migrationFingerprint) throw new Error("Packaged image and planned release differ");
        console.log(JSON.stringify({ digest: migration.digest, from: migration.from, target: migration.target,
          steps: migration.steps.length, auth: migration.auth, stepsDigest: migration.stepsDigest }));
      } else if (operation === "maintain") {
        // The approved steps run in one transaction; the receipt follows the schema and Better Auth certification.
        const [installed, interrupted] = certifiedReleases();
        const administrator = adminConnection();
        const auth = "/app/node_modules/@codexia/api/dist/auth-schema.js";
        const { verifyAuthSchema } = await import(auth);
        const { Pool } = createRequire(realpathSync(auth))("pg");
        const { applied } = await schema.applyPostgresMigration(administrator, {
          installedDirectory: installed.directory,
          digest: fingerprint,
          ...held(interrupted, rest[0], rest[1]),
          ownerRole: "codexia_owner",
          applicationRole: "codexia",
          authRole: "codexia_auth_runtime",
          verify: async () => {
            const pool = new Pool({ connectionString: administrator, options: "-c search_path=codexia_auth" });
            try {
              await verifyAuthSchema(pool);
            } finally {
              await pool.end();
            }
          },
        });
        console.log(applied.length ? "MAINTAINED_SCHEMA" : "VERIFIED_EXACT_SCHEMA");
      } else if (operation === "verify-prepared") {
        if (identity.migrationFingerprint !== fingerprint ||
            await schema.assertPostgresSchemaConverged(adminConnection()) !== fingerprint) {
          throw new Error("The prepared application is not the exact candidate schema");
        }
        if (!["auth-absent", "empty-auth-schema"].includes(rest[0])) {
          const auth = "/app/node_modules/@codexia/api/dist/auth-schema.js";
          const { verifyAuthSchema } = await import(auth);
          const { Pool } = createRequire(realpathSync(auth))("pg");
          const pool = new Pool({ connectionString: adminConnection(), options: "-c search_path=codexia_auth" });
          try { await verifyAuthSchema(pool); } finally { await pool.end(); }
        }
        console.log("VERIFIED_PREPARED_SCHEMA");
      } else if (operation === "receipt") {
        // Read-only: whether the database still carries exactly the release of this image. The release receipt is written
        // last, so only a zero native diff against the image declarations proves that no approved DDL has been applied.
        const observed = await schema.inspectPostgresSchema(connection);
        let detail;
        const physical = observed.state === "converged"
          ? await schema.assertPostgresSchemaConverged(adminConnection()).then(() => true, error => { detail = String(error.message).slice(0, 300); return false; }) : false;
        console.log(JSON.stringify({ state: observed.state, fingerprint: observed.fingerprint ?? null, physical, ...(detail ? { detail } : {}) }));
      } else if (operation === "apply") {
        // Schema initialization is a protected administrator action: the administrator creates every
        // object as the NOLOGIN owner, and the application login only receives DML afterwards.
        const adminPassword = readFileSync("/run/secrets/admin-password", "utf8").trim();
        if (!/^[a-fA-F0-9]{64}$/.test(adminPassword)) throw new Error("Database administrator secret is invalid");
        const administrator = `postgres://codexia_admin:${adminPassword}@codexia-db:5432/codexia`;
        const applied = await schema.initializeFreshPostgresSchema(administrator, { ownerRole: "codexia_owner", applicationRole: "codexia" });
        await schema.reconcilePostgresPrivileges(administrator, { ownerRole: "codexia_owner", applicationRole: "codexia" });
        console.log(applied.length ? "INITIALIZED_FRESH_SCHEMA" : "VERIFIED_EXACT_SCHEMA");
      } else {
        const observed = await schema.inspectPostgresSchema(connection);
        const expected = fingerprint === "candidate" ? identity.migrationFingerprint : fingerprint;
        if (operation === "require-pristine" && observed.state !== "pristine") {
          throw new Error("Fresh owner setup refuses an existing application schema");
        }
        if (operation === "require-schema" && (observed.state !== "converged" || observed.fingerprint !== expected ||
            identity.migrationFingerprint !== expected)) {
          throw new Error("Bootstrap resumption requires the exact approved application schema release binding");
        }
        // An interrupted first initialization stays unbound; applying the same packaged release resumes it,
        // and the schema library itself refuses a different release, application data or unknown objects.
        if (operation === "require-resumable" && (observed.state === "pristine" || observed.fingerprint !== expected ||
            identity.migrationFingerprint !== expected)) {
          throw new Error("Bootstrap resumption requires an interrupted or converged application schema of the approved release");
        }
      }
    ' "$@"
}

verify_bootstrap_resume(){
  local expected_database="$1" fingerprint="$2" database intent
  local state_dir="$HOME/.local/state/codexia-deploy"
  require_clean_auth_database_target
  intent="$state_dir/owner-setup.intent"
  [[ -f "$intent" && ! -L "$intent" && -O "$intent" && "$(stat -c %a -- "$intent")" == 600 &&
     "$(cat -- "$intent")" == "$repository:$repository_id:$owner_id:$expected_database:$image" ]] ||
    die 'Bootstrap resumption requires the exact recorded initial installation'
  for evidence in owner-setup.installation owner-setup.promoted owner-setup.grant owner-setup.grant.pending cutover-transaction.json; do
    [[ ! -e "$state_dir/$evidence" && ! -L "$state_dir/$evidence" ]] ||
      die 'Bootstrap resumption requires a target without owner setup or cutover evidence'
  done
  database="$(admin_psql <<'SQL'
SELECT system_identifier || chr(58) || (SELECT oid FROM pg_database WHERE datname=current_database())
FROM pg_control_system()
WHERE NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='codexia_auth');
SQL
)"
  [[ "$database" == "$expected_database" ]] ||
    die 'Bootstrap resumption no longer matches the current database or Auth schema state'
  application_schema require-resumable "$fingerprint"
}

verify_empty_auth_resume(){
  local expected_database="$1" fingerprint="$2"
  local state_dir="$HOME/.local/state/codexia-deploy" intent database
  require_clean_auth_database_target
  intent="$state_dir/owner-setup.intent"
  [[ -f "$intent" && ! -L "$intent" && -O "$intent" && "$(stat -c %a -- "$intent")" == 600 &&
     "$(cat -- "$intent")" == "$repository:$repository_id:$owner_id:$expected_database:$image" ]] ||
    die 'Empty-auth resumption requires the exact recorded initial installation'
  for evidence in owner-setup.installation owner-setup.promoted owner-setup.grant owner-setup.grant.pending cutover-transaction.json; do
    [[ ! -e "$state_dir/$evidence" && ! -L "$state_dir/$evidence" ]] ||
      die 'Empty-auth resumption found owner or API deployment residue'
  done
  database="$(admin_psql <<'SQL'
SELECT system_identifier || chr(58) || d.oid::text
FROM pg_control_system(), pg_database d JOIN pg_namespace n ON n.nspname='codexia_auth'
JOIN pg_roles r ON r.rolname='codexia_auth_runtime' AND n.nspowner=r.oid
WHERE d.datname=current_database() AND r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb
  AND NOT r.rolcreaterole AND NOT r.rolinherit AND NOT r.rolreplication AND NOT r.rolbypassrls
  AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
  AND NOT EXISTS (SELECT FROM pg_default_acl WHERE defaclrole=r.oid)
  AND NOT EXISTS (SELECT FROM aclexplode(COALESCE(n.nspacl, acldefault('n',n.nspowner))) a WHERE a.grantee<>n.nspowner)
  AND NOT EXISTS (SELECT FROM pg_depend dep WHERE dep.refclassid='pg_namespace'::regclass AND dep.refobjid=n.oid)
  AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace=n.oid)
  AND NOT EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace=n.oid)
  AND NOT EXISTS (SELECT FROM pg_type t WHERE t.typnamespace=n.oid)
SQL
)"
  [[ "$database" == "$expected_database" ]] || die 'Empty-auth resumption no longer matches the approved database or namespace'
  application_schema require-schema "$fingerprint"
  assert_role_state
}

assert_role_security(){
  admin_psql <<'SQL'
DO $codexia_auth_check$
DECLARE
  auth_role_oid oid;
  role_is_restricted boolean;
  invalid_auth_memberships integer;
BEGIN
  SELECT oid INTO auth_role_oid FROM pg_authid WHERE rolname='codexia_auth_runtime';
  IF auth_role_oid IS NULL THEN RAISE EXCEPTION 'Auth runtime role is missing'; END IF;
  SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
    INTO role_is_restricted
  FROM pg_roles WHERE rolname='codexia_auth_runtime';
  IF NOT role_is_restricted THEN RAISE EXCEPTION 'Auth runtime role has unexpected PostgreSQL attributes'; END IF;
  SELECT count(*) INTO invalid_auth_memberships FROM pg_auth_members WHERE member=auth_role_oid OR roleid=auth_role_oid;
  IF invalid_auth_memberships<>0 THEN RAISE EXCEPTION 'Auth runtime role has unexpected role memberships'; END IF;
END
$codexia_auth_check$;
SQL
}

assert_role_state(){
  assert_role_security
  admin_psql <<'SQL'
DO $codexia_auth_check$
DECLARE
  auth_role_oid oid;
  invalid_auth_table_grants integer;
  invalid_auth_sequence_grants integer;
  invalid_schema_create integer;
  invalid_auth_table_owners integer;
  invalid_auth_schema_grants integer;
  invalid_auth_object_grants integer;
  invalid_auth_function_owners integer;
BEGIN
  SELECT oid INTO auth_role_oid FROM pg_authid WHERE rolname='codexia_auth_runtime';
  IF auth_role_oid IS NULL THEN RAISE EXCEPTION 'Auth runtime role is missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='codexia_auth' AND nspowner=auth_role_oid) THEN
    RAISE EXCEPTION 'Auth schema is missing or has an unexpected owner';
  END IF;
  SELECT count(*) INTO invalid_auth_schema_grants
  FROM pg_namespace n,
       LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n',n.nspowner))) acl
  WHERE n.nspname='codexia_auth' AND acl.grantee<>auth_role_oid;
  IF invalid_auth_schema_grants<>0 THEN RAISE EXCEPTION 'Auth schema is granted to another role or PUBLIC'; END IF;
  SELECT count(*) INTO invalid_auth_table_owners
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='codexia_auth' AND c.relkind IN ('r','p','v','m','f','S') AND c.relowner<>auth_role_oid;
  IF invalid_auth_table_owners<>0 THEN RAISE EXCEPTION 'Auth schema contains objects owned by another role'; END IF;
  SELECT count(*) INTO invalid_auth_function_owners
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='codexia_auth' AND p.proowner<>auth_role_oid;
  IF invalid_auth_function_owners<>0 THEN RAISE EXCEPTION 'Auth schema contains functions owned by another role'; END IF;
  SELECT count(*) INTO invalid_auth_object_grants
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace,
       LATERAL aclexplode(c.relacl) acl
  WHERE n.nspname='codexia_auth' AND c.relkind IN ('r','p','v','m','f','S') AND acl.grantee<>auth_role_oid;
  IF invalid_auth_object_grants<>0 THEN RAISE EXCEPTION 'Auth schema objects are granted to another role or PUBLIC'; END IF;
  SELECT count(*) INTO invalid_auth_object_grants
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace,
       LATERAL aclexplode(p.proacl) acl
  WHERE n.nspname='codexia_auth' AND acl.grantee<>auth_role_oid;
  IF invalid_auth_object_grants<>0 THEN RAISE EXCEPTION 'Auth schema functions are granted to another role or PUBLIC'; END IF;
  SELECT count(*) INTO invalid_auth_table_grants
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('codexia_auth','information_schema') AND n.nspname NOT LIKE 'pg_%'
    AND c.relkind IN ('r','p','v','m','f')
    AND (has_table_privilege('codexia_auth_runtime',c.oid,'SELECT') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'INSERT') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'UPDATE') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'DELETE') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'TRUNCATE') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'REFERENCES') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'TRIGGER'));
  IF invalid_auth_table_grants<>0 THEN RAISE EXCEPTION 'Auth runtime role can access tables outside codexia_auth'; END IF;
  SELECT count(*) INTO invalid_auth_sequence_grants
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('codexia_auth','information_schema') AND n.nspname NOT LIKE 'pg_%'
    AND c.relkind='S' AND (has_sequence_privilege('codexia_auth_runtime',c.oid,'USAGE') OR
                           has_sequence_privilege('codexia_auth_runtime',c.oid,'SELECT') OR
                           has_sequence_privilege('codexia_auth_runtime',c.oid,'UPDATE'));
  IF invalid_auth_sequence_grants<>0 THEN RAISE EXCEPTION 'Auth runtime role can access sequences outside codexia_auth'; END IF;
  SELECT count(*) INTO invalid_schema_create
  FROM pg_namespace n
  WHERE n.nspname NOT IN ('codexia_auth','information_schema') AND n.nspname NOT LIKE 'pg_%'
    AND has_schema_privilege('codexia_auth_runtime',n.oid,'CREATE');
  IF invalid_schema_create<>0 THEN RAISE EXCEPTION 'Auth runtime role can create objects outside codexia_auth'; END IF;
END
$codexia_auth_check$;
SQL
}

assert_role_permissions(){
  assert_role_security
  admin_psql <<'SQL'
DO $codexia_auth_check$
DECLARE
  invalid_auth_table_grants integer;
  invalid_auth_sequence_grants integer;
  invalid_schema_create integer;
BEGIN
  SELECT count(*) INTO invalid_auth_table_grants
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('codexia_auth','information_schema') AND n.nspname NOT LIKE 'pg_%'
    AND c.relkind IN ('r','p','v','m','f')
    AND (has_table_privilege('codexia_auth_runtime',c.oid,'SELECT') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'INSERT') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'UPDATE') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'DELETE') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'TRUNCATE') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'REFERENCES') OR
         has_table_privilege('codexia_auth_runtime',c.oid,'TRIGGER'));
  IF invalid_auth_table_grants<>0 THEN RAISE EXCEPTION 'Auth runtime role can access tables outside codexia_auth'; END IF;
  SELECT count(*) INTO invalid_auth_sequence_grants
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('codexia_auth','information_schema') AND n.nspname NOT LIKE 'pg_%'
    AND c.relkind='S' AND (has_sequence_privilege('codexia_auth_runtime',c.oid,'USAGE') OR
                           has_sequence_privilege('codexia_auth_runtime',c.oid,'SELECT') OR
                           has_sequence_privilege('codexia_auth_runtime',c.oid,'UPDATE'));
  IF invalid_auth_sequence_grants<>0 THEN RAISE EXCEPTION 'Auth runtime role can access sequences outside codexia_auth'; END IF;
  SELECT count(*) INTO invalid_schema_create
  FROM pg_namespace n
  WHERE n.nspname NOT IN ('codexia_auth','information_schema') AND n.nspname NOT LIKE 'pg_%'
    AND has_schema_privilege('codexia_auth_runtime',n.oid,'CREATE');
  IF invalid_schema_create<>0 THEN RAISE EXCEPTION 'Auth runtime role can create objects outside codexia_auth'; END IF;
END
$codexia_auth_check$;
SQL
}

# No SQL change or owner/grant transfer is permitted in this operation. The same observed DB must
# remain empty and in the authenticated, pre-grant installation state until the atomic intent replacement.
require_preparation(){
  local prior="$1" expected_db="$2" fingerprint="$3" checkpoint="$4" intent="$HOME/.local/state/codexia-deploy/owner-setup.intent"
  local state_dir="$HOME/.local/state/codexia-deploy"
  require_clean_auth_database_target
  [[ -f "$intent" && ! -L "$intent" && -O "$intent" && "$(stat -c %a -- "$intent")" == 600 &&
     "$(cat -- "$intent")" == "$repository:$repository_id:$owner_id:$expected_db:$prior" ]] ||
    die 'The certified installation intent changed'
  if [[ "$checkpoint" == auth-absent || "$checkpoint" == empty-auth-schema ]]; then
    # Reuse the exact existing markerless checkpoint proof with the recorded old image.
    local image="$prior"
    if [[ "$checkpoint" == empty-auth-schema ]]; then
      verify_empty_auth_resume "$expected_db" "$fingerprint"
    else
      verify_bootstrap_resume "$expected_db" "$fingerprint"
    fi
    [[ "$(admin_psql <<'SQL'
SELECT NOT EXISTS (SELECT FROM public.project);
SQL
)" == t ]] || die 'The prepared authoring database is no longer empty'
    return
  fi
  local marker="$state_dir/owner-setup.installation"
  case "${CODEXIA_PREPARED_MARKER_PRESENT:-true}" in
    true) [[ -f "$marker" && ! -L "$marker" && -O "$marker" && "$(stat -c %a -- "$marker")" == 600 &&
          "$(cat -- "$marker")" == "${expected_db%%:*}" ]] || die 'The prepared installation marker changed' ;;
    false) [[ "$checkpoint" == pending && ! -e "$marker" && ! -L "$marker" ]] || die 'The prepared installation marker appeared after approval' ;;
    *) die 'Invalid approved installation marker state' ;;
  esac
  for evidence in owner-setup.grant owner-setup.grant.pending cutover-transaction.json; do
    [[ ! -e "$state_dir/$evidence" && ! -L "$state_dir/$evidence" ]] || die 'Preparation has unknown owner or deployment evidence'
  done
  if [[ "$checkpoint" != pending ]]; then
    # The observer owns grant/Owner/Passkey/runtime proof; do not duplicate its SQL or return credential material.
    [[ "${CODEXIA_PREPARED_OWNER_SHA256:-}" =~ ^[a-f0-9]{64}$ ]] || die 'Approved Owner preservation evidence is missing'
    [[ "$(admin_psql <<'SQL'
SELECT system_identifier || chr(58) || (SELECT oid FROM pg_database WHERE datname=current_database())
FROM pg_control_system() WHERE NOT EXISTS (SELECT FROM public.project);
SQL
)" == "$expected_db" ]] || die 'The DB or authoring contents changed'
    "$HOME/.local/bin/codexia-preflight-observe" verify-prepared-owner "$CODEXIA_PREPARED_OWNER_SHA256" "$checkpoint" 9>&9 || die 'The approved grant or Owner evidence changed'
    return
  fi
  [[ ! -e "$state_dir/owner-setup.promoted" && ! -L "$state_dir/owner-setup.promoted" ]] || die 'Preparation has Owner activation evidence'
  local database
  database="$(admin_psql <<'SQL'
SELECT system_identifier || chr(58) || (SELECT oid FROM pg_database WHERE datname=current_database())
FROM pg_control_system()
WHERE NOT EXISTS (SELECT FROM public.project)
  AND NOT EXISTS (SELECT FROM codexia_auth."user")
  AND NOT EXISTS (SELECT FROM codexia_auth."account")
  AND NOT EXISTS (SELECT FROM codexia_auth."passkey")
  AND NOT EXISTS (SELECT FROM codexia_auth."session")
  AND NOT EXISTS (SELECT FROM codexia_auth."verification")
  AND NOT EXISTS (SELECT FROM codexia_auth."oauthClient")
  AND NOT EXISTS (SELECT FROM codexia_auth.owner_setup WHERE grant_id IS NOT NULL OR grant_digest IS NOT NULL OR expires_at IS NOT NULL OR consumed_at IS NOT NULL OR owner_id IS NOT NULL);
SQL
)"
  [[ "$database" == "$expected_db" ]] || die 'The DB, owner, grant or authoring contents changed'
}

case "$operation" in
  rebind-prepared)
    required_secrets=()
    if [[ "$7" == auth-absent || "$7" == empty-auth-schema ]]; then required_secrets=(base-only); fi
    "$HOME/.local/bin/codexia-preflight-observe" verify-secret-identities "$8" "${required_secrets[@]}" 9>&9 || die 'Podman credential identities changed after approval'
    require_preparation "$4" "$5" "$6" "$7"
    if [[ "${#required_secrets[@]}" == 0 ]]; then assert_role_state; fi
    if [[ -n "${CODEXIA_PREPARED_MIGRATION_DIGEST:-}${CODEXIA_PREPARED_MIGRATION_PRIOR:-}" ]]; then
      [[ "$7" == pending && "${CODEXIA_PREPARED_MIGRATION_DIGEST:-}" =~ ^sha256:[a-f0-9]{64}$ ]] &&
        reviewed_image "${CODEXIA_PREPARED_MIGRATION_PRIOR:-}" || die 'Prepared schema maintenance requires its approved migration digest and certified prior image'
      installed="$(installed_release "$CODEXIA_PREPARED_MIGRATION_PRIOR")" || die 'Cannot read the certified prior release'
      printf '%s\n' "$installed" | application_schema maintain "$CODEXIA_PREPARED_MIGRATION_DIGEST"
    fi
    application_schema verify-prepared "$6" "$7"
    require_preparation "$4" "$5" "$6" "$7"
    "$HOME/.local/bin/codexia-preflight-observe" verify-secret-identities "$8" "${required_secrets[@]}" 9>&9 || die 'Podman credential identities changed after approval'
    state_dir="$HOME/.local/state/codexia-deploy"
    temporary="$(mktemp "$state_dir/.owner-setup.XXXXXX")"
    printf '%s\n' "$repository:$repository_id:$owner_id:$5:$image" >"$temporary"
    sync -f -- "$temporary"
    mv -fT -- "$temporary" "$state_dir/owner-setup.intent"
    sync -f -- "$state_dir"
    ;;
  inspect)
    admin_psql <<'SQL'
SELECT json_build_object(
  'applicationConverged', COALESCE(obj_description('public'::regnamespace, 'pg_namespace') ~ '^codexia-schema:sha256:[a-f0-9]{64}$', false),
  'roleExists', EXISTS (SELECT 1 FROM pg_roles WHERE rolname='codexia_auth_runtime'),
  'schemaExists', EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='codexia_auth'),
  'schemaOwner', COALESCE((SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='codexia_auth'),''),
  'authObjects', (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='codexia_auth' AND c.relkind IN ('r','p','v','m','f'))
)::text;
SQL
    ;;
  initialize-application)
    require_clean_auth_database_target
    if [[ $# == 4 ]]; then
      state_dir="$HOME/.local/state/codexia-deploy"
      intent="$state_dir/owner-setup.intent"
      database="$(admin_psql <<'SQL'
SELECT system_identifier || chr(58) || (SELECT oid FROM pg_database WHERE datname=current_database())
FROM pg_control_system()
WHERE NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='codexia_auth');
SQL
)"
      [[ "$database" =~ ^[1-9][0-9]{0,19}:[1-9][0-9]{0,9}$ ]] ||
        die 'Fresh owner setup requires a known PostgreSQL database without an auth schema'
      if [[ -e "$intent" || -L "$intent" ]]; then
        [[ -f "$intent" && ! -L "$intent" && -O "$intent" && "$(stat -c %a -- "$intent")" == 600 &&
           "$(cat -- "$intent")" == "$repository:$repository_id:$owner_id:$database:$image" ]] ||
          die 'Fresh owner setup must match the recorded database and Full image'
      else
        for evidence in owner-setup.installation owner-setup.promoted owner-setup.grant owner-setup.grant.pending; do
          [[ ! -e "$state_dir/$evidence" && ! -L "$state_dir/$evidence" ]] ||
            die 'Fresh owner setup refuses existing owner installation evidence'
        done
        [[ ! -e "$HOME/.config/codexia-auth/runtime.env" && ! -L "$HOME/.config/codexia-auth/runtime.env" ]] ||
          die 'Fresh owner setup refuses existing runtime configuration'
        application_schema require-pristine
        temporary="$(mktemp "$state_dir/.owner-setup.XXXXXX")"
        printf '%s\n' "$repository:$repository_id:$owner_id:$database:$image" >"$temporary"
        mv -fT -- "$temporary" "$intent"
        sync -f -- "$state_dir"
      fi
    fi
    application_schema apply
    ;;
  plan-maintenance)
    installed="$(installed_release "$4")" || die 'Cannot read the certified installed release'
    interrupted=''
    if [[ $# == 7 ]]; then interrupted="$(installed_release "$7")" || die 'Cannot read the interrupted release'; fi
    printf '%s\n%s\n' "$installed" "$interrupted" | application_schema plan "${@:5:2}"
    ;;
  apply-maintenance)
    # The Deployment Engine owns approval, host lock, writer stop, the closed publication gate and the pre-change
    # backup. This operation applies exactly the approved steps and refuses to run while an API writer is up.
    # The initial-installation guard is not used: an installed deployment's release records must stay intact.
    if [[ "$(podman container inspect --format '{{.State.Running}}' codexia-api 2>/dev/null || true)" == true ]]; then
      die 'Schema maintenance requires the API writer to be stopped'
    fi
    installed="$(installed_release "$4")" || die 'Cannot read the certified installed release'
    interrupted=''
    if [[ $# == 8 ]]; then interrupted="$(installed_release "$8")" || die 'Cannot read the interrupted release'; fi
    printf '%s\n%s\n' "$installed" "$interrupted" | application_schema maintain "${@:5:3}"
    ;;
  schema-receipt)
    application_schema receipt
    ;;
  verify-bootstrap-resume)
    if [[ $# == 6 ]]; then
      verify_empty_auth_resume "$4" "$5"
    else
      verify_bootstrap_resume "$4" "$5"
    fi
    ;;
  verify-empty-auth-resume-held)
    verify_empty_auth_resume "$4" "$5"
    ;;
  verify)
    read_auth_password
    assert_role_security
    runtime_user="$(PGPASSWORD="$auth_password" psql -X -qAtw -v ON_ERROR_STOP=1 -h "$db_socket" -U codexia_auth_runtime -d codexia -c 'SELECT current_user')" ||
      die 'Auth runtime role password or login is invalid'
    [[ "$runtime_user" == codexia_auth_runtime ]] || die 'Auth runtime role login identity is invalid'
    printf '%s\n' 'AUTH_RUNTIME_ROLE_VERIFIED'
    ;;
  verify-permissions)
    assert_role_permissions
    schema_exists="$(admin_psql <<'SQL'
SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='codexia_auth');
SQL
)"
    if [[ "$schema_exists" == t ]]; then assert_role_state; fi
    printf '%s\n' 'AUTH_RUNTIME_ROLE_PERMISSIONS_VERIFIED'
    ;;
  converge)
    if [[ $# == 5 ]]; then verify_bootstrap_resume "$4" "$5"; fi
    if [[ $# == 6 ]]; then verify_empty_auth_resume "$4" "$5"; fi
    read_auth_password
    {
      printf "\\set auth_password_b64 '%s'\n" "$auth_password_b64"
      cat <<'SQL'
SELECT format('CREATE ROLE codexia_auth_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', convert_from(decode(:'auth_password_b64','base64'),'UTF8'))
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='codexia_auth_runtime')
\gexec
DO $codexia_auth_existing_schema_check$
DECLARE auth_role_oid oid;
BEGIN
  SELECT oid INTO auth_role_oid FROM pg_authid WHERE rolname='codexia_auth_runtime';
  IF auth_role_oid IS NULL THEN RAISE EXCEPTION 'Auth runtime role could not be created'; END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='codexia_auth' AND nspowner<>auth_role_oid) THEN
    RAISE EXCEPTION 'Auth schema exists with an unexpected owner';
  END IF;
END
$codexia_auth_existing_schema_check$;
  SELECT format('CREATE SCHEMA codexia_auth AUTHORIZATION codexia_auth_runtime')
WHERE NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='codexia_auth')
\gexec
GRANT CONNECT ON DATABASE codexia TO codexia_auth_runtime;
GRANT USAGE, CREATE ON SCHEMA codexia_auth TO codexia_auth_runtime;
ALTER ROLE codexia_auth_runtime IN DATABASE codexia SET search_path TO codexia_auth;
SQL
    } | admin_psql
    assert_role_state
    runtime_user="$(PGPASSWORD="$auth_password" psql -X -qAtw -v ON_ERROR_STOP=1 -h "$db_socket" -U codexia_auth_runtime -d codexia -c 'SELECT current_user || chr(124) || current_schema()')" ||
      die 'Auth runtime role password or login is invalid'
    [[ "$runtime_user" == 'codexia_auth_runtime|codexia_auth' ]] || die 'Auth runtime role search path is invalid'
    printf '%s\n' 'AUTH_RUNTIME_ROLE_AND_SCHEMA_VERIFIED'
    ;;
esac
