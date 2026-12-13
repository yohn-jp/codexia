# Embedded in both dpkg maintainer scripts; do not depend on an installed package payload.
codexia_assert_host_lock_free() (
  if entry="$(getent passwd codexia)"; then
    home="$(printf '%s\n' "$entry" | cut -d: -f6)"
  else
    # getent exit 2 is "key not found"; other failures do not prove a fresh host.
    [ "$?" -eq 2 ] && exit 0
    exit 1
  fi
  case "$home" in /*) ;; *) exit 1 ;; esac
  lock="$home/.local/state/codexia-deploy/host.lock"
  [ ! -L "$lock" ] || exit 1
  [ -e "$lock" ] || exit 0
  # dpkg owns its database lock throughout the package operation. The deployment side checks that
  # lock only after it acquires host.lock. Here, only probe the existing inode; never create a lock.
  if [ -f "$lock" ] && flock --exclusive --nonblock 9 9< "$lock"; then exit 0; fi
  echo "停止: 配備のhost.lockを確認できない。配備の完了後に標準のapt更新・削除を再実行する" >&2
  exit 1
)
