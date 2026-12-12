#!/usr/bin/env bash
set -euo pipefail

engine=podman
if [[ "${OCI_ENGINE:-podman}" != podman ]]; then
  echo 'Product OCI verification requires rootless Podman.' >&2
  exit 2
fi
source "$(dirname "$0")/../../shared/podman.sh"
codexia_podman_require_local_rootless
source "$(dirname "$0")/better-auth-fixture.sh"
command -v curl >/dev/null 2>&1 || {
  echo "curl is required for the HTTP startup check." >&2
  exit 2
}

# OCI verification runs on fresh runners without a workspace install.
# Bootstrap only the locked root parser dependency when it is not already present.
if ! node --input-type=module -e "await import('parse5')" >/dev/null 2>&1; then
  command -v corepack >/dev/null 2>&1 || {
    echo 'Corepack is needed to install the pinned verification parser; run pnpm install --frozen-lockfile.' >&2
    exit 2
  }
  corepack pnpm@12.21.0 install --filter . --frozen-lockfile --ignore-scripts
fi

image="${CODEXIA_OCI_IMAGE:-codexia:verification}"
port="${CODEXIA_OCI_PORT:-3040}"
profile="${CODEXIA_PROFILE:-core}"
container="codexia-verify-$$"
database_container="codexia-verify-db-$$"
bootstrap_container="codexia-verify-auth-bootstrap-$$"
oidc_container="codexia-verify-auth-oidc-$$"
verification_network="codexia-verify-net-$$"

case "$profile" in
  core|full) ;;
  *) echo "CODEXIA_PROFILE must be core or full." >&2; exit 2 ;;
esac

secret_directory=""
cleanup() {
  "$engine" rm --volumes --force "$container" "$bootstrap_container" "$oidc_container" "$database_container" >/dev/null 2>&1 || true
  "$engine" network rm "$verification_network" >/dev/null 2>&1 || true
  if [[ -n "$secret_directory" ]]; then rm -rf "$secret_directory"; fi
}
trap cleanup EXIT INT TERM
# Preserve the failing command location without logging secret-bearing arguments.
trap 'status=$?; printf "OCI verification failed at line %s (exit %s)\\n" "$LINENO" "$status" >&2; "$engine" ps --all --filter "name=$database_container" --filter "name=$container" --filter "name=$oidc_container" --filter "name=$bootstrap_container" >&2 || true' ERR

secret_directory="$(mktemp -d "${TMPDIR:-/tmp}/codexia-oci-secrets.XXXXXX")"
umask 077

if [[ "${CODEXIA_OCI_RELEASE_REUSED:-}" == true ]]; then
  [[ "$profile" == full && "$image" == 'codexia-ci:full' ]] || {
    echo 'Only an independently selected Full release image may skip a tag build.' >&2; exit 2;
  }
  [[ "$(podman image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" == linux/amd64 ]] || exit 2
  echo 'Using same-tree, previously tested OCI Full image for release-time smoke.'
elif [[ -n "${CODEXIA_OCI_PREBUILT_DIR:-}" ]]; then
  [[ "$profile" == full && "$image" == 'codexia-verification:full' ]] || {
    echo 'Only the certified combined Full image can bypass the duplicate build.' >&2; exit 2;
  }
  node scripts/verification/artifacts/oci-image.mjs loaded "$CODEXIA_OCI_PREBUILT_DIR"
  echo 'Reused independently verified OCI Full image without rebuilding.'
else
  codexia_podman_build_amd64 --pull --build-arg "PROFILE=$profile" --tag "$image" .
fi
setup_oci_postgres "$engine" "$verification_network" "$database_container" "$secret_directory" 40 0.5
setup_oci_better_auth "$engine" "$image" "$verification_network" "$database_container" "$secret_directory" "$bootstrap_container" "$oidc_container"

"$engine" run --detach \
  --name "$container" \
  --network "$verification_network" --network-alias codexia-api \
  --stop-timeout 30 \
  --publish "127.0.0.1:${port}:3000" \
  --volume "$secret_directory/postgres-password:/run/secrets/app-password:ro" \
  "${oci_auth_runtime_args[@]}" \
  --env CODEXIA_DATA_DIR=/data \
  --env CODEXIA_DATABASE_PASSWORD_FILE=/run/secrets/app-password \
  --env CODEXIA_DATABASE_USER=codexia \
  --env CODEXIA_DATABASE_NAME=codexia_verify \
  --env "CODEXIA_DATABASE_HOST=$database_container" \
  --env CODEXIA_DATABASE_MIGRATE_ON_START=1 \
  "$image" >/dev/null

wait_oci_api_ready "$engine" "$container" "$port" 40 0.5

node scripts/verification/runtime/oci-http.mjs "http://127.0.0.1:${port}" "$profile"
session_status="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:${port}/api/session")"
[[ "$session_status" == 401 ]] || { echo "Unauthenticated API session returned HTTP $session_status." >&2; exit 1; }
"$engine" exec "$oidc_container" node /fixture/fixture.mjs authorize "$OCI_AUTH_IOS_CLIENT" "$oci_owner_subject" >/dev/null
uid="$("$engine" exec "$container" node -p 'process.getuid()')"
[[ "$uid" == 1000 ]] || {
  echo "Expected the application to run as UID 1000; got $uid." >&2
  exit 1
}
"$engine" exec "$container" node -e "require('node:fs').writeFileSync('/data/.oci-smoke', 'ok'); require('node:fs').unlinkSync('/data/.oci-smoke')"

echo "OCI startup checks passed: production ${profile} profile, Better Auth owner session, HTTP probes, nonroot UID, and writable /data."
"$engine" image inspect --format 'Image ID: {{.Id}}; manifest digest: {{.Digest}} ({{.Os}}/{{.Architecture}})' "$image"

"$engine" stats --no-stream --format 'Startup cgroup measurement: memory {{.MemUsage}}; PIDs {{.PIDs}}' "$container"
"$engine" exec "$container" node -e '
const fs = require("node:fs");
let processCount = 0;
let rssKiB = 0;
for (const pid of fs.readdirSync("/proc").filter((entry) => /^\d+$/u.test(entry))) {
  if (Number(pid) === process.pid) continue;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    processCount += 1;
    rssKiB += Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/mu)?.[1] ?? 0);
  } catch {}
}
console.log(`Startup process measurement: ${processCount} processes; ${rssKiB} KiB aggregate RSS (measurement helper excluded)`);
'
stop_oci_api_gracefully "$engine" "$container"
echo "OCI shutdown check passed: SIGTERM invoked the API close/drain path without publishing."
