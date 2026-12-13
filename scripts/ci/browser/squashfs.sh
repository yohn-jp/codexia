#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  mount)
    : "${GH_TOKEN:?registry token required}" "${RUNNER_TEMP:?runner temporary directory required}" "${GITHUB_ENV:?GitHub environment file required}"
    pins="$(node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { CHROMIUM_SQUASHFS, PLAYWRIGHT_IMAGE_DIGESTS } from './scripts/ci/browser/image-digests.mjs';
assert.equal(CHROMIUM_SQUASHFS.sourceImageDigest, PLAYWRIGHT_IMAGE_DIGESTS.chromium);
console.log(CHROMIUM_SQUASHFS.reference, CHROMIUM_SQUASHFS.sha256, PLAYWRIGHT_IMAGE_DIGESTS.chromium);
JS
)"
    read -r BUNDLE_REFERENCE EXPECTED_DIGEST source_digest <<< "$pins"
    [[ "$EXPECTED_DIGEST" =~ ^[0-9a-f]{64}$ ]]
    bash scripts/ci/browser/install-oras.sh "$RUNNER_TEMP/oras"
    auth="$(mktemp -d)"
    trap 'rm -rf "$auth"' EXIT
    mkdir "$RUNNER_TEMP/chromium-input"
    started="$(date +%s%N)"
    printf '%s' "$GH_TOKEN" | docker --config "$auth" login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
    timeout 60s "$RUNNER_TEMP/oras/oras" pull --registry-config "$auth/config.json" --output "$RUNNER_TEMP/chromium-input" "$BUNDLE_REFERENCE"
    finished="$(date +%s%N)"
    awk -v start="$started" -v end="$finished" -v bytes="$(stat -c %s "$RUNNER_TEMP/chromium-input/chromium.squashfs")" 'BEGIN { printf "SQUASHFS_TRANSFER seconds=%.6f bytes=%s\n", (end-start)/1e9, bytes }'
    image="$RUNNER_TEMP/chromium-input/chromium.squashfs"
    test -f "$image" && test ! -L "$image"
    printf '%s  %s\n' "$EXPECTED_DIGEST" "$image" | sha256sum --check --strict
    mkdir "$RUNNER_TEMP/chromium-mounted"
    sudo mount -t squashfs -o loop,ro,nodev,nosuid "$image" "$RUNNER_TEMP/chromium-mounted"
    findmnt --mountpoint "$RUNNER_TEMP/chromium-mounted"
    {
      echo "PLAYWRIGHT_BROWSERS_PATH=$RUNNER_TEMP/chromium-mounted"
      echo "CODEXIA_PLAYWRIGHT_IMAGE_DIGEST=$source_digest"
      echo "CODEXIA_CHROMIUM_SQUASHFS_SHA256=$EXPECTED_DIGEST"
      echo "CODEXIA_CHROMIUM_SQUASHFS_REFERENCE=$BUNDLE_REFERENCE"
    } >> "$GITHUB_ENV"
    ;;
  unmount)
    set -euo pipefail
    mount_dir="$RUNNER_TEMP/chromium-mounted"
    mountpoint -q "$mount_dir" || exit 0
    sudo umount "$mount_dir" && exit 0
    # The disposable GitHub host can keep a read descriptor after Chromium exits.
    # Detach only for its root observer, never for a job-owned holder or an unknown host.
    if [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] &&
      sudo lsof -w -Fpcu +f -- "$mount_dir" | awk '
        function allowed() { return command ~ /^provjobd[0-9]*$/ && uid == "0" }
        /^p/ { if (holders && !allowed()) refused = 1; holders++; command = uid = "" }
        /^c/ { command = substr($0, 2) }
        /^u/ { uid = substr($0, 2) }
        END { exit !(holders && !refused && allowed()) }
      ' &&
      sudo umount --lazy -- "$mount_dir" && ! mountpoint -q "$mount_dir"; then
      echo "Detached the Chromium SquashFS from the disposable runner; only the host observer retains a reference."
      exit 0
    fi
    # Keep the failure; name the holders (no command lines, which may carry secrets).
    set +e
    echo "::group::Chromium SquashFS holders"
    sudo lsof -w +f -- "$mount_dir"
    sudo ps -eo pid,ppid,pgid,sid,user,lstart,stat,comm --forest
    echo "::endgroup::"
    exit 1
    ;;
  *) echo "Usage: squashfs.sh mount|unmount" >&2; exit 2 ;;
esac
