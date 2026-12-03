#!/usr/bin/env bash
# Run a command under the deployment host lock. When the common engine already holds it (declared by
# CODEXIA_HOST_LOCK_HOLDER_PID) the holder is verified instead of taking a second lock, which would deadlock against
# the caller; otherwise the lock is taken here exactly as before. Never runs the command without one of the two.
set -eu
lock=$1; shift
if [[ -n "${CODEXIA_HOST_LOCK_HOLDER_PID:-}" ]]; then
  python3 "$(dirname "$0")/host-lock-held.py" "$lock" "$CODEXIA_HOST_LOCK_HOLDER_PID" >/dev/null ||
    { echo 'The common engine host lock is not held as declared' >&2; exit 75; }
  exec "$@"
fi
exec /usr/bin/flock --exclusive --nonblock "$lock" "$@"
