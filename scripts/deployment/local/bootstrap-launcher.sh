#!/bin/bash
# Thin shared entry for doctor/plan/run. The deployment decisions remain in bootstrap.mjs.
set -euo pipefail

export PATH=/usr/local/bin:/usr/bin:/bin
cd /
authority="$(readlink -f /opt/codexia/bootstrap-authority/current || true)"
contract="$authority/deploy/product-contract.json"
[[ -n "$authority" && -r "$contract" ]] || { printf 'Bootstrap の事前準備を認定checkoutから実行してください。\n' >&2; exit 2; }

read -r expected_uid expected_gid < <(python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(c["serviceUid"], c["serviceGid"])' "$contract")
[[ "$expected_uid" =~ ^[1-9][0-9]*$ && "$expected_gid" =~ ^[1-9][0-9]*$ ]] || { printf 'サービスアカウント契約が不正です。\n' >&2; exit 2; }
account="$(getent passwd "$expected_uid")" || { printf 'サービスアカウントを確認できません。\n' >&2; exit 2; }
IFS=: read -r username _ account_uid account_gid _ service_home _ <<<"$account"
[[ "$username" == codexia && "$account_uid" == "$expected_uid" && "$account_gid" == "$expected_gid" && "$service_home" == /* ]] || {
  printf 'サービスアカウントのOS情報が契約と一致しません。\n' >&2
  exit 2
}
service_checkout="$service_home/codexia"
if [[ "$(id -u)" == 0 ]]; then
  [[ "${1:-}" == run && -n "${SUDO_USER:-}" && "$SUDO_USER" != root && "$SUDO_USER" != "$username" ]] || {
    printf '特権が必要な run は独立した運用者から sudo で実行してください。doctor/plan はサービスアカウントで実行します。\n' >&2
    exit 2
  }
  shift
  mapfile -d '' -t approved_source < "$authority/source"
  operator_checkout="${approved_source[0]}"
  approved_commit="${approved_source[1]}"
  # Verify both checkouts as their owners; only the installed root-owned supervisor runs with privilege.
  for principal in "$SUDO_USER" "$username"; do
    if [[ "$principal" == "$SUDO_USER" ]]; then checkout="$operator_checkout"; else checkout="$service_checkout"; fi
    head="$(/usr/bin/sudo -u "$principal" -H -- /usr/bin/git -C "$checkout" rev-parse --verify HEAD)"
    status="$(/usr/bin/sudo -u "$principal" -H -- /usr/bin/git -C "$checkout" status --porcelain --untracked-files=all)"
    if [[ "$head" != "$approved_commit" || -n "$status" ]]; then
      printf '認定checkoutのSHAまたはclean状態を確認できません。運用者側とサービス側のcheckoutを確認し、事前準備を再実行してください。\n' >&2
      exit 2
    fi
  done
  exec /usr/bin/python3 -I "$authority/scripts/deployment/local/privilege-supervisor.py" "$@"
fi

[[ "$(id -u)" == "$expected_uid" && "$(id -g)" == "$expected_gid" ]] || {
  printf 'サービスアカウント（contract uid/gid %s/%s）として起動してください。\n' "$expected_uid" "$expected_gid" >&2
  exit 2
}
cd "$service_checkout"
terminal_type="${TERM:-dumb}"
[[ "$terminal_type" =~ ^[A-Za-z0-9._+-]{1,64}$ ]] || terminal_type=dumb
color_terminal="${COLORTERM:-}"
[[ "$color_terminal" =~ ^[A-Za-z0-9._+-]{1,64}$ ]] || color_terminal=
no_color=""
[[ -z "${NO_COLOR+x}" ]] || no_color=1
environment=("HOME=$service_home" "USER=$username" "LOGNAME=$username" \
  "XDG_RUNTIME_DIR=/run/user/$expected_uid" "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$expected_uid/bus" \
  PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 "TERM=$terminal_type" "COLORTERM=$color_terminal")
[[ -z "$no_color" ]] || environment+=(NO_COLOR=1)
exec /usr/bin/env -i "${environment[@]}" \
  /usr/local/bin/node "$service_checkout/scripts/deployment/local/bootstrap.mjs" "$@"
