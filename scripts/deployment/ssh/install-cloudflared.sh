#!/usr/bin/env bash
set -euo pipefail
umask 077

# The release pin (version in the URL and its SHA-256) is owned by deploy/ansible/repository-vars.yml.
readonly vars_file=${BASH_SOURCE[0]%/*}/../../../deploy/ansible/repository-vars.yml
readonly url=$(sed -n 's/^codexia_connector_binary_url: //p' "$vars_file")
readonly digest=$(sed -n 's/^codexia_connector_binary_sha256: //p' "$vars_file")
readonly version=$(sed -n 's|.*/download/\([0-9.]*\)/cloudflared-linux-amd64$|\1|p' <<<"$url")
[[ -n $version && $digest =~ ^[a-f0-9]{64}$ ]] || {
  echo 'The pinned cloudflared release is not declared in repository-vars.yml.' >&2
  exit 1
}
readonly runner_temp=${RUNNER_TEMP:?Missing GitHub Actions runner temporary directory}
readonly target="$runner_temp/cloudflared"
[[ -d $runner_temp && ! -L $runner_temp ]] || {
  echo 'RUNNER_TEMP must be an existing real directory.' >&2
  exit 1
}
partial=$(mktemp "$runner_temp/.cloudflared.XXXXXX")
trap 'rm -f -- "$partial"' EXIT

[[ ! -e $target && ! -L $target ]] || {
  echo 'A cloudflared client already exists in RUNNER_TEMP.' >&2
  exit 1
}
curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location \
  "$url" \
  --output "$partial"
printf '%s  %s\n' "$digest" "$partial" | sha256sum --check --status
chmod 0700 "$partial"
client_version=$("$partial" version)
[[ $client_version == "cloudflared version $version"* ]] || {
  echo 'The downloaded cloudflared client reports an unexpected version.' >&2
  exit 1
}
mv -- "$partial" "$target"
trap - EXIT
