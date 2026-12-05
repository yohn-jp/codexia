#!/usr/bin/env bash
# Thin shared entry for doctor/plan/run. The deployment decisions remain in bootstrap.mjs.
set -euo pipefail

script_path="$(readlink -f -- "${BASH_SOURCE[0]}")"
repo_root="$(cd "$(dirname "$script_path")/../../.." && pwd -P)"
contract="$repo_root/deploy/product-contract.json"
[[ -r "$contract" ]] || { printf 'Bootstrap契約を読み取れません。認定checkoutから起動してください。\n' >&2; exit 2; }

read -r expected_uid expected_gid < <(python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(c["serviceUid"], c["serviceGid"])' "$contract")
[[ "$expected_uid" =~ ^[1-9][0-9]*$ && "$expected_gid" =~ ^[1-9][0-9]*$ ]] || { printf 'サービスアカウント契約が不正です。\n' >&2; exit 2; }
[[ "$(id -u)" == "$expected_uid" && "$(id -g)" == "$expected_gid" ]] || {
  printf 'サービスアカウント（contract uid/gid %s/%s）として起動してください。\n' "$expected_uid" "$expected_gid" >&2
  exit 2
}
account="$(getent passwd "$expected_uid")" || { printf 'サービスアカウントを確認できません。\n' >&2; exit 2; }
IFS=: read -r username _ account_uid account_gid _ service_home _ <<<"$account"
[[ "$username" == codexia && "$account_uid" == "$expected_uid" && "$account_gid" == "$expected_gid" && "$service_home" == /* ]] || {
  printf 'サービスアカウントのOS情報が契約と一致しません。\n' >&2
  exit 2
}
export HOME="$service_home" USER="$username" LOGNAME="$username"
export XDG_RUNTIME_DIR="/run/user/$expected_uid"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
export PATH=/usr/local/bin:/usr/bin:/bin
unset GH_TOKEN GITHUB_TOKEN CLOUDFLARE_API_TOKEN TF_VAR_cloudflare_api_token
exec /usr/local/bin/node "$repo_root/scripts/deployment/local/bootstrap.mjs" "$@"
