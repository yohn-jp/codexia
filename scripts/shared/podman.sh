#!/usr/bin/env bash
# Canonical local product OCI operations. Callers own exact-source admission,
# credentials, proof obligations and resource lifecycle.
codexia_podman_require_local_rootless() {
  local state
  command -v podman >/dev/null || { echo 'Podman is required.' >&2; return 2; }
  state="$(podman info --format '{{.Host.Security.Rootless}} {{.Host.ServiceIsRemote}}')" || return
  [[ "$state" == 'true false' ]] || { echo 'Local rootless Podman is required.' >&2; return 2; }
}

codexia_podman_login_ghcr() {
  : "${GHCR_TOKEN:?GHCR token required}" "${GITHUB_ACTOR:?GitHub actor required}"
  printf '%s' "$GHCR_TOKEN" | podman login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
}

# Docker v2 media format preserves HEALTHCHECK; the engine is Podman only.
codexia_podman_build_amd64() {
  podman version >&2
  podman build --format docker --platform linux/amd64 "$@"
}

codexia_podman_save() (
  set -euo pipefail
  local image="$1" archive="$2"
  case "$archive" in
    *.tar.gz)
      if command -v pigz >/dev/null 2>&1; then
        podman save --format docker-archive "$image" | pigz -1 -p 2 > "$archive"
      else
        podman save --format docker-archive "$image" | gzip -1 > "$archive"
      fi
      ;;
    *.tar) podman save --format docker-archive -o "$archive" "$image" ;;
    *) echo 'Expected .tar or .tar.gz image archive.' >&2; return 2 ;;
  esac
)

codexia_podman_load() {
  podman load --input "$1"
}

codexia_podman_push_tag() {
  local image="$1" tag="$2" digest_file="$3"
  podman tag "$image" "$tag" &&
    podman push --digestfile "$digest_file" "$tag"
}

codexia_podman_pull_digest_id() {
  local image="$1"
  [[ "$image" =~ @sha256:[a-f0-9]{64}$ ]] || { echo 'Immutable image digest required.' >&2; return 2; }
  podman pull "$image" >&2 || return
  podman image inspect --format '{{.Id}}' "$image"
}
