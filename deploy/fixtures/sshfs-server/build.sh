#!/usr/bin/env bash
# Produce a same-run immutable OCI artifact before disposable lifecycle jobs start.
set -Eeuo pipefail
: "${CODEXIA_LIFECYCLE_SOURCE_SHA:?}"
[[ "$CODEXIA_LIFECYCLE_SOURCE_SHA" =~ ^[a-f0-9]{40}$ ]]
: "${RUNNER_TEMP:?}"
: "${GITHUB_WORKSPACE:?}"
cd "$GITHUB_WORKSPACE"
work="$RUNNER_TEMP/lifecycle-sshfs"
mkdir -p "$work"
source "$GITHUB_WORKSPACE/scripts/shared/podman.sh"
codexia_podman_require_local_rootless
base='docker.io/library/debian:bookworm-slim'
podman pull "$base"
pinned_base="$(podman image inspect "$base" --format '{{json .RepoDigests}}' | node -e '
let raw="";process.stdin.on("data",c=>raw+=c).on("end",()=>{
  const refs=JSON.parse(raw);
  const normalized=refs.map(x=>x.startsWith("debian@")?"docker.io/library/"+x:x);
  const hit=normalized.find(x=>x.startsWith("docker.io/library/debian@sha256:")&&
    /^[a-f0-9]{64}$/.test(x.split("@sha256:")[1]||""));
  if(!hit)process.exit(1);
  console.log(hit.startsWith("docker.io/")?hit:"docker.io/library/"+hit);
})')"
[[ "$pinned_base" =~ ^docker.io/library/debian@sha256:[0-9a-f]{64}$ ]]
if [[ "${1:-}" == --cache-key ]]; then
  : "${GITHUB_OUTPUT:?}"
  content_digest="$(sha256sum deploy/fixtures/sshfs-server/Dockerfile deploy/fixtures/sshfs-server/entrypoint.sh deploy/fixtures/sshfs-server/build.sh scripts/shared/podman.sh | sha256sum | cut -d ' ' -f 1)"
  [[ "$content_digest" =~ ^[0-9a-f]{64}$ ]]
  printf 'key=sshfs-v1-amd64-%s-%s\n' "${pinned_base##*sha256:}" "$content_digest" >> "$GITHUB_OUTPUT"
  exit 0
fi
[[ $# == 0 ]] || { echo 'Unsupported SSHFS fixture builder option' >&2; exit 2; }
image="codexia-sshfs-fixture:ci-$CODEXIA_LIFECYCLE_SOURCE_SHA"
context=deploy/fixtures/sshfs-server
# A repository/ref-scoped GitHub cache can hold a previously verified immutable
# image. The cached source/run receipt must still bind the same Dockerfile,
# entrypoint and pulled base digest. Never restore private keys or skip the
# fresh SSH/health smoke proof on cache hits.
cache_dir="${CODEXIA_SSHFS_CACHE_DIR:-}"
cache_reused=false
if [[ -n "$cache_dir" && -f "$cache_dir/manifest.json" && -f "$cache_dir/sshfs-fixture.tar" ]]; then
  cached_identity=""
  if cached_identity="$(node scripts/verification/artifacts/sshfs-fixture.mjs cache "$cache_dir" "$pinned_base")"; then
    read -r cached_image cached_id <<< "$cached_identity"
    if podman load --input "$cache_dir/sshfs-fixture.tar" >/dev/null 2>&1 &&
       [[ "$(podman image inspect "$cached_image" --format '{{.Id}}' 2>/dev/null)" == "$cached_id" ]]; then
      podman tag "$cached_image" "$image"
      cache_reused=true
    fi
  fi
fi
if [[ "$cache_reused" != true ]]; then
  codexia_podman_build_amd64 --build-arg "BASE_IMAGE=$pinned_base" \
    -t "$image" -f "$context/Dockerfile" "$context"
fi
test "$(podman image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
cp "$work/key.pub" "$work/authorized_keys"
chmod 0600 "$work/authorized_keys" "$work/key"
# Map the authorized_keys ownership through the rootless user namespace.
backup_uid="$(podman run --rm --entrypoint id "$image" -u codexia-backup)"
podman unshare chown "$backup_uid:$backup_uid" "$work/authorized_keys"
cleanup() {
  if [[ ${SSHFS_SMOKE_PASSED:-false} != true ]]; then podman logs --tail 80 codexia-sshfs-smoke >&2 || true; fi
  podman rm -f codexia-sshfs-smoke >/dev/null 2>&1 || true
  rm -f "$work/key" "$work/key.pub" "$work/authorized_keys" "$work/known_hosts"
}
trap cleanup EXIT
podman run -d --name codexia-sshfs-smoke \
  --mount "type=bind,source=$work/authorized_keys,target=/home/codexia-backup/.ssh/authorized_keys,readonly" \
  --health-interval=1s --health-start-period=5s \
  -p 127.0.0.1:2223:2222 "$image"
timeout 30s podman wait --interval 250ms --condition healthy codexia-sshfs-smoke >/dev/null
[[ "$(podman inspect --format '{{.State.Health.Status}}' codexia-sshfs-smoke)" == healthy ]]
podman exec codexia-sshfs-smoke test -s /etc/ssh/fixture-host-keys/ssh_host_ed25519_key.pub
server_key="$(podman exec codexia-sshfs-smoke cat /etc/ssh/fixture-host-keys/ssh_host_ed25519_key.pub)"
printf '[127.0.0.1]:2223 %s\n' "$server_key" >"$work/known_hosts"
ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$work/known_hosts" -o ConnectTimeout=10 \
  -i "$work/key" -p 2223 codexia-backup@127.0.0.1 true
SSHFS_SMOKE_PASSED=true
codexia_podman_save "$image" "$work/sshfs-fixture.tar"
PINNED_BASE="$pinned_base" IMAGE="$image" python3 - <<'PY'
import hashlib, json, os, pathlib, subprocess
root = pathlib.Path(os.environ['GITHUB_WORKSPACE'])
folder = pathlib.Path(os.environ['RUNNER_TEMP']) / 'lifecycle-sshfs'
def sha(p):
    h = hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()
archive = folder / 'sshfs-fixture.tar'
value = {
    'schemaVersion': 1,
    'sourceSha': os.environ['CODEXIA_LIFECYCLE_SOURCE_SHA'],
    'runId': int(os.environ['GITHUB_RUN_ID']),
    'runAttempt': int(os.environ['GITHUB_RUN_ATTEMPT']),
    'platform': 'linux/amd64',
    'image': os.environ['IMAGE'],
    'imageId': 'sha256:' + subprocess.check_output(['podman', 'image', 'inspect', os.environ['IMAGE'], '--format', '{{.Id}}'], text=True).strip().removeprefix('sha256:'),
    'baseImage': os.environ['PINNED_BASE'],
    'dockerfileSha256': sha(root / 'deploy/fixtures/sshfs-server/Dockerfile'),
    'entrypointSha256': sha(root / 'deploy/fixtures/sshfs-server/entrypoint.sh'),
    'archiveSha256': sha(archive),
    'archiveBytes': archive.stat().st_size
}
(folder / 'manifest.json').write_text(json.dumps(value, indent=2) + '\n')
PY
node scripts/verification/artifacts/sshfs-fixture.mjs "$work"
# The cache action writes only after this fresh health/SSH smoke and source proof.
# Cache entries contain no private keys; the run-specific artifact remains separate.
if [[ -n "$cache_dir" && ! -e "$cache_dir/manifest.json" ]]; then
  mkdir -p "$cache_dir"
  cp --reflink=auto "$work/sshfs-fixture.tar" "$cache_dir/sshfs-fixture.tar"
  cp "$work/manifest.json" "$cache_dir/manifest.json"
fi
echo "Prebuilt SSHFS fixture validated: $image (cached=$cache_reused)"
