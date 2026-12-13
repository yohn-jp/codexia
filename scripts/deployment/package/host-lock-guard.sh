#!/bin/sh
# 更新・削除を、稼働中の配備（host.lockの保持者）と並行させない。
# サービスアカウントまたはhost.lockが未作成なら競合相手が存在しないため通す。
set -e
home="$(getent passwd codexia | cut -d: -f6)" || exit 0
lock="$home/.local/state/codexia-deploy/host.lock"
[ -n "$home" ] && [ -e "$lock" ] || exit 0
# 相互排他: aptはdpkgロックを保持したままここでhost.lockを確認し、配備エンジンはhost.lock取得後にdpkgロックを確認する（どちらが先でも一方が拒否される）。
# 標準のflockで競合の有無を見る。取得できれば稼働中の配備はなく、そのまま標準aptが続行できる。保持されていれば、保持者が自分を呼んだ既存配備エンジンとして検証できる場合だけ通す。
flock --nonblock "$lock" true && exit 0
if [ -n "${CODEXIA_HOST_LOCK_HOLDER_PID:-}" ] && python3 -I "$(dirname "$0")/deploy/ansible/host-lock-held.py" "$lock" "$CODEXIA_HOST_LOCK_HOLDER_PID" >/dev/null; then exit 0; fi
echo "停止: 配備がhost.lockを保持している。配備の完了後に標準のapt更新・削除を再実行する" >&2
exit 1
