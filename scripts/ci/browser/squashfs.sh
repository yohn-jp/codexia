#!/usr/bin/env bash
set -euo pipefail
runtime="${2:-chromium}"
[[ "$runtime" == chromium || "$runtime" == swift ]] || exit 2
: "${RUNNER_TEMP:?runner temporary directory required}"
mount_dir="$RUNNER_TEMP/$runtime-mounted"
input_dir="$RUNNER_TEMP/$runtime-input"
oras_dir="$RUNNER_TEMP/oras"
[[ "$runtime" == chromium ]] || oras_dir="$RUNNER_TEMP/swift-oras"

# Swift owns private per-run paths. Never remove an image while its root-owned mount is still attached.
cleanup_swift() {
  [[ "$runtime" == swift ]] || return 0
  if mountpoint -q "$mount_dir"; then return 1; fi
  [[ ! -L "$mount_dir" && ! -L "$input_dir" && ! -L "$oras_dir" ]] || return 1
  if [[ -d "$mount_dir" ]]; then rmdir -- "$mount_dir" || return 1; fi
  rm -rf -- "$input_dir" "$oras_dir"
}

case "${1:-}" in
  mount)
    : "${GH_TOKEN:?registry token required}" "${GITHUB_ACTOR:?registry actor required}"
    if [[ "$runtime" == chromium ]]; then
      : "${GITHUB_ENV:?GitHub environment file required}"
      pins="$(node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { CHROMIUM_SQUASHFS, PLAYWRIGHT_IMAGE_DIGESTS } from './scripts/ci/browser/image-digests.mjs';
assert.equal(CHROMIUM_SQUASHFS.sourceImageDigest, PLAYWRIGHT_IMAGE_DIGESTS.chromium);
console.log(CHROMIUM_SQUASHFS.reference, CHROMIUM_SQUASHFS.sha256, PLAYWRIGHT_IMAGE_DIGESTS.chromium);
JS
)"
    else
      [[ "$(id -u)" != 0 ]]
      pins="$(jq -er '
        select(.sha256 == .squashfs.sourceArchiveSha256) |
        [.squashfs.reference, .squashfs.sha256, .sha256, .squashfs.bytes] | @tsv
      ' scripts/ios/swift-linux-toolchain.json)"
    fi
    read -r BUNDLE_REFERENCE EXPECTED_DIGEST source_digest expected_bytes <<< "$pins"
    [[ "$BUNDLE_REFERENCE" =~ ^ghcr\.io/yohn-jp/codexia/$runtime-squashfs@sha256:[0-9a-f]{64}$ ]]
    [[ "$EXPECTED_DIGEST" =~ ^[0-9a-f]{64}$ ]]
    if [[ "$runtime" == swift ]]; then
      [[ "$source_digest" =~ ^[0-9a-f]{64}$ && "$expected_bytes" =~ ^[1-9][0-9]*$ ]]
      # Refuse existing paths rather than attaching or deleting an unknown input/mount.
      [[ ! -e "$input_dir" && ! -L "$input_dir" && ! -e "$oras_dir" && ! -L "$oras_dir" && ! -e "$mount_dir" && ! -L "$mount_dir" ]]
    fi
    auth="$(mktemp -d)"
    owned_mount=false
    owns_paths=false
    trap '
      status=$?
      rm -rf -- "$auth" || status=1
      if [[ "$runtime" == swift && "$status" != 0 ]] && "$owns_paths"; then
        if "$owned_mount" && mountpoint -q "$mount_dir"; then bash "$0" unmount swift || true
        else cleanup_swift || true
        fi
      fi
      exit "$status"
    ' EXIT
    if [[ "$runtime" == swift ]]; then
      mkdir -m 700 "$input_dir" "$oras_dir" "$mount_dir"
      owns_paths=true
    fi
    bash scripts/ci/browser/install-oras.sh "$oras_dir"
    [[ "$runtime" == swift ]] || mkdir "$input_dir"
    started="$(date +%s%N)"
    printf '%s' "$GH_TOKEN" | docker --config "$auth" login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
    if [[ "$runtime" == swift ]]; then
      "$oras_dir/oras" manifest fetch --registry-config "$auth/config.json" "$BUNDLE_REFERENCE" > "$auth/manifest.json"
      jq -e --arg digest "sha256:$EXPECTED_DIGEST" --arg source "sha256:$source_digest" --argjson bytes "$expected_bytes" '
        .artifactType == "application/vnd.yohn.codexia.swift.squashfs.v1" and
        .annotations["io.yohn.codexia.source-archive-digest"] == $source and
        (.layers | length) == 1 and .layers[0].digest == $digest and .layers[0].size == $bytes and
        .layers[0].mediaType == "application/vnd.yohn.codexia.squashfs"
      ' "$auth/manifest.json"
    fi
    timeout 60s "$oras_dir/oras" pull --registry-config "$auth/config.json" --output "$input_dir" "$BUNDLE_REFERENCE"
    finished="$(date +%s%N)"
    awk -v start="$started" -v end="$finished" -v bytes="$(stat -c %s "$input_dir/$runtime.squashfs")" 'BEGIN { printf "SQUASHFS_TRANSFER seconds=%.6f bytes=%s\n", (end-start)/1e9, bytes }'
    image="$input_dir/$runtime.squashfs"
    test -f "$image" && test ! -L "$image"
    printf '%s  %s\n' "$EXPECTED_DIGEST" "$image" | sha256sum --check --strict
    if [[ "$runtime" == swift ]]; then
      [[ "$(stat -c %s "$image")" == "$expected_bytes" ]]
    else
      mkdir "$mount_dir"
    fi
    owned_mount=true
    sudo mount -t squashfs -o loop,ro,nodev,nosuid "$image" "$mount_dir"
    findmnt --mountpoint "$mount_dir"
    if [[ "$runtime" == swift ]]; then
      read -r filesystem options <<< "$(findmnt -n -o FSTYPE,OPTIONS --mountpoint "$mount_dir")"
      [[ "$filesystem" == squashfs && ",$options," == *,ro,* && ",$options," == *,nodev,* && ",$options," == *,nosuid,* ]]
    fi
    if [[ "$runtime" == chromium ]]; then
      {
        echo "PLAYWRIGHT_BROWSERS_PATH=$mount_dir"
        echo "CODEXIA_PLAYWRIGHT_IMAGE_DIGEST=$source_digest"
        echo "CODEXIA_CHROMIUM_SQUASHFS_SHA256=$EXPECTED_DIGEST"
        echo "CODEXIA_CHROMIUM_SQUASHFS_REFERENCE=$BUNDLE_REFERENCE"
      } >> "$GITHUB_ENV"
    fi
    ;;
  unmount)
    set -euo pipefail
    [[ ! -L "$mount_dir" ]]
    mountpoint -q "$mount_dir" || exit 0
    if sudo umount "$mount_dir"; then cleanup_swift; exit 0; fi
    # The disposable GitHub host can keep a read descriptor after the tool exits.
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
      echo "Detached the $runtime SquashFS from the disposable runner; only the host observer retains a reference."
      # Lazy detach does not guarantee the image has been released. Do not delete it here.
      exit 0
    fi
    # Keep the failure; name the holders (no command lines, which may carry secrets).
    set +e
    echo "::group::$runtime SquashFS holders"
    sudo lsof -w +f -- "$mount_dir"
    sudo ps -eo pid,ppid,pgid,sid,user,lstart,stat,comm --forest
    echo "::endgroup::"
    exit 1
    ;;
  *) echo "Usage: squashfs.sh mount|unmount [chromium|swift]" >&2; exit 2 ;;
esac
