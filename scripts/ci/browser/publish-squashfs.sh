#!/usr/bin/env bash
set -euo pipefail
source_image="${1:?digest-pinned source image required}"
[[ "$source_image" =~ ^ghcr\.io/yohn-jp/codexia/playwright-ubuntu-chromium@sha256:[0-9a-f]{64}$ ]]
source_digest="${source_image##*@}"
: "${GH_TOKEN:?registry token required}" "${GITHUB_ACTOR:?}" "${GITHUB_REPOSITORY:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}" "${GITHUB_SHA:?}"
test "$GITHUB_REPOSITORY" = yohn-jp/codexia
work="$(mktemp -d)"
container=""
trap 'if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi; rm -rf "$work"' EXIT
mkdir "$work/docker" "$work/browsers"
printf '%s' "$GH_TOKEN" | docker --config "$work/docker" login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
docker --config "$work/docker" pull --platform linux/amd64 "$source_image"
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$source_image")" = linux/amd64
container="$(docker create "$source_image")"
docker cp "$container:/ms-playwright/." "$work/browsers/"
test -n "$(find "$work/browsers" -type f -name chrome-headless-shell -print -quit)"
if ! command -v mksquashfs >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends squashfs-tools
fi
mksquashfs "$work/browsers" "$work/chromium.squashfs" -noappend -comp zstd -Xcompression-level 1 -b 262144 -all-root -no-xattrs -processors 2
bundle_digest="$(sha256sum "$work/chromium.squashfs" | cut -d ' ' -f 1)"
bundle_size="$(stat -c %s "$work/chromium.squashfs")"
bash "$(dirname "$0")/install-oras.sh" "$work/tools"
oras="$work/tools/oras"
package="ghcr.io/yohn-jp/codexia/chromium-squashfs"
tag="chromium-${source_digest#sha256:}-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
(
  cd "$work"
  "$oras" push --registry-config "$work/docker/config.json" "$package:$tag" \
    --artifact-type application/vnd.yohn.codexia.chromium.squashfs.v1 \
    --annotation "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
    --annotation "org.opencontainers.image.revision=$GITHUB_SHA" \
    --annotation "io.yohn.codexia.source-image-digest=$source_digest" \
    chromium.squashfs:application/vnd.yohn.codexia.squashfs
)
manifest_digest="$("$oras" resolve --registry-config "$work/docker/config.json" "$package:$tag")"
[[ "$manifest_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
"$oras" manifest fetch --registry-config "$work/docker/config.json" "$package@$manifest_digest" > "$work/manifest.json"
jq -e --arg digest "sha256:$bundle_digest" --arg source "$source_digest" --argjson size "$bundle_size" '
  .artifactType == "application/vnd.yohn.codexia.chromium.squashfs.v1" and
  .annotations["io.yohn.codexia.source-image-digest"] == $source and
  (.layers | length) == 1 and .layers[0].digest == $digest and .layers[0].size == $size and
  .layers[0].mediaType == "application/vnd.yohn.codexia.squashfs"
' "$work/manifest.json"
printf 'SQUASHFS_PUBLISHED reference=%s@%s sha256=%s bytes=%s source=%s\n' "$package" "$manifest_digest" "$bundle_digest" "$bundle_size" "$source_digest" | tee -a "$GITHUB_STEP_SUMMARY"
