#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly pin_file=${BASH_SOURCE[0]%/*}/../../../deploy/connector.json
mapfile -t pin < <(node --input-type=module - "$pin_file" <<'NODE'
import { readFile } from 'node:fs/promises';
const pin = JSON.parse(await readFile(process.argv[2], 'utf8'));
const url = new URL(pin.url);
const expected = `https://github.com/cloudflare/cloudflared/releases/download/${pin.version}/cloudflared-linux-amd64`;
if (pin.format !== 'codexia-connector/v1' || !/^\d+\.\d+\.\d+$/.test(pin.version) || pin.url !== expected ||
    url.protocol !== 'https:' || url.hostname !== 'github.com' || !/^[a-f0-9]{64}$/.test(pin.sha256)) {
  throw new Error('Invalid pinned connector declaration');
}
process.stdout.write(`${pin.url}\n${pin.sha256}\n${pin.version}\n`);
NODE
)
readonly url=${pin[0]:-}
readonly digest=${pin[1]:-}
readonly version=${pin[2]:-}
[[ -n $version && $digest =~ ^[a-f0-9]{64}$ ]] || {
  echo 'The pinned cloudflared release is not declared in deploy/connector.json.' >&2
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
