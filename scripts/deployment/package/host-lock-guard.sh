#!/bin/sh
# 更新・削除を、導入入口が保持するhost.lockの配下に限る。保持の検証は既存の検証器（deploy/ansible/host-lock-held.py）をそのまま使う。
# サービスアカウントまたはhost.lockが未作成なら競合相手が存在しないため通す。
set -e
home="$(getent passwd codexia | cut -d: -f6)" || exit 0
lock="$home/.local/state/codexia-deploy/host.lock"
[ -n "$home" ] && [ -e "$lock" ] || exit 0
python3 -I "$(dirname "$0")/deploy/ansible/host-lock-held.py" "$lock" "${CODEXIA_HOST_LOCK_HOLDER_PID:-0}" >/dev/null || {
  echo "停止: host.lockを保持した導入入口（install.sh）の配下でだけ更新・削除できる。直接のapt/dpkg操作は行わない" >&2
  exit 1
}
