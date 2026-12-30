#!/usr/bin/env bash
set -euo pipefail
runtime=chromium
[[ "${1:-}" != swift ]] || runtime=swift
: "${GH_TOKEN:?registry token required}" "${GITHUB_ACTOR:?}" "${GITHUB_REPOSITORY:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}" "${GITHUB_SHA:?}"
test "$GITHUB_REPOSITORY" = yohn-jp/codexia
test "${GITHUB_REF:-}" = refs/heads/main
[[ "${GITHUB_EVENT_NAME:-}" == push || "${GITHUB_EVENT_NAME:-}" == workflow_dispatch ]]
work="$(mktemp -d)"
container=""
trap 'if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi; rm -rf "$work"' EXIT
mkdir "$work/docker" "$work/runtime"
if [[ "$runtime" == chromium ]]; then
  source_image="${1:?digest-pinned source image required}"
  [[ "$source_image" =~ ^ghcr\.io/yohn-jp/codexia/playwright-ubuntu-chromium@sha256:[0-9a-f]{64}$ ]]
  source_digest="${source_image##*@}"
  source_annotation=io.yohn.codexia.source-image-digest
  printf '%s' "$GH_TOKEN" | docker --config "$work/docker" login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
  docker --config "$work/docker" pull --platform linux/amd64 "$source_image"
  test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$source_image")" = linux/amd64
  container="$(docker create "$source_image")"
  docker cp "$container:/ms-playwright/." "$work/runtime/"
  test -n "$(find "$work/runtime" -type f -name chrome-headless-shell -print -quit)"
else
  [[ $# == 1 && "$(uname -s):$(uname -m)" == Linux:x86_64 ]]
  config=scripts/ios/swift-linux-toolchain.json
  version_line="$(jq -er .versionLine "$config")"
  url="$(jq -er .url "$config")"
  archive_sha="$(jq -er .sha256 "$config")"
  [[ "$archive_sha" =~ ^[0-9a-f]{64}$ ]]
  [[ "$url" == https://download.swift.org/* ]]
  source_digest="sha256:$archive_sha"
  source_annotation=io.yohn.codexia.source-archive-digest
  curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 10 --max-time 480 \
    "$url" --output "$work/swift.tar.gz"
  printf '%s  %s\n' "$archive_sha" "$work/swift.tar.gz" | sha256sum --check --strict
  tar -xzf "$work/swift.tar.gz" -C "$work/runtime" --strip-components=1 --no-same-owner
  rm "$work/swift.tar.gz"
  observed="$(env -u GH_TOKEN -u GITHUB_TOKEN "$work/runtime/usr/bin/swift" --version)"
  grep -Fxq "$version_line" <<< "$observed"
  grep -Fxq 'Target: x86_64-unknown-linux-gnu' <<< "$observed"
  printf '%s' "$GH_TOKEN" | docker --config "$work/docker" login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
fi
if ! command -v mksquashfs >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends squashfs-tools
fi
mksquashfs "$work/runtime" "$work/$runtime.squashfs" -noappend -comp zstd -Xcompression-level 1 -b 262144 -all-root -no-xattrs -processors 2
bundle_digest="$(sha256sum "$work/$runtime.squashfs" | cut -d ' ' -f 1)"
bundle_size="$(stat -c %s "$work/$runtime.squashfs")"
bash "$(dirname "$0")/install-oras.sh" "$work/tools"
oras="$work/tools/oras"
package="ghcr.io/yohn-jp/codexia/$runtime-squashfs"
artifact_type="application/vnd.yohn.codexia.$runtime.squashfs.v1"
tag="$runtime-${source_digest#sha256:}-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
(
  cd "$work"
  "$oras" push --registry-config "$work/docker/config.json" "$package:$tag" \
    --artifact-type "$artifact_type" \
    --annotation "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
    --annotation "org.opencontainers.image.revision=$GITHUB_SHA" \
    --annotation "$source_annotation=$source_digest" \
    "$runtime.squashfs":application/vnd.yohn.codexia.squashfs
)
manifest_digest="$("$oras" resolve --registry-config "$work/docker/config.json" "$package:$tag")"
[[ "$manifest_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
"$oras" manifest fetch --registry-config "$work/docker/config.json" "$package@$manifest_digest" > "$work/manifest.json"
jq -e --arg digest "sha256:$bundle_digest" --arg source "$source_digest" --arg annotation "$source_annotation" --arg type "$artifact_type" --argjson size "$bundle_size" '
  .artifactType == $type and
  .annotations[$annotation] == $source and
  (.layers | length) == 1 and .layers[0].digest == $digest and .layers[0].size == $size and
  .layers[0].mediaType == "application/vnd.yohn.codexia.squashfs"
' "$work/manifest.json"
printf 'SQUASHFS_PUBLISHED reference=%s@%s sha256=%s bytes=%s source=%s\n' "$package" "$manifest_digest" "$bundle_digest" "$bundle_size" "$source_digest" | tee -a "$GITHUB_STEP_SUMMARY"
