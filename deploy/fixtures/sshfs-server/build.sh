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
image="codexia-sshfs-fixture:ci-$CODEXIA_LIFECYCLE_SOURCE_SHA"
context=deploy/fixtures/sshfs-server
# Reuse only a previously smoke-tested immutable artifact from this exact PR.
# The read-only selector verifies its original run/job/digest and current input
# hashes. Every run generates new SSH credentials and repeats the live smoke.
cache_reused=false
if [[ -n "${GH_TOKEN:-}" && -n "${GITHUB_HEAD_REF:-}" ]]; then
  cache_dir="$RUNNER_TEMP/lifecycle-sshfs-reuse"
  if cached_identity="$(node scripts/verification/artifacts/sshfs-fixture.mjs restore "$cache_dir" "$pinned_base")"; then
    read -r cached_image cached_id <<< "$cached_identity"
    if codexia_podman_load "$cache_dir/sshfs-fixture.tar" >/dev/null 2>&1; then
      loaded_id="$(podman image inspect "$cached_image" --format '{{.Id}}' 2>/dev/null || true)"
      if [[ "$loaded_id" =~ ^(sha256:)?[a-f0-9]{64}$ ]] &&
         [[ "sha256:${loaded_id#sha256:}" == "$cached_id" ]] &&
         [[ "$(podman image inspect "$cached_image" --format '{{.Os}}/{{.Architecture}}' 2>/dev/null)" == linux/amd64 ]] &&
         podman tag "$cached_image" "$image"; then
        cache_reused=true
      fi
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
echo "Prebuilt SSHFS fixture validated: $image (reused=$cache_reused)"
