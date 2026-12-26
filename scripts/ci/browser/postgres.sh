#!/usr/bin/env bash
set -euo pipefail

state="${RUNNER_TEMP:?}/browser-postgres"
if [[ "$1" == start ]]; then
  grep -Fxq "Image=${POSTGRES_IMAGE:?}" deploy/quadlet/codexia-db.container
  mkdir -m 700 "$state"
  cat /proc/sys/kernel/random/uuid > "$state/project"
elif [[ "$1" == stop && ! -s "$state/project" ]]; then
  exit 0
fi
compose=(docker compose --project-name "browser-$(<"$state/project")" --file scripts/ci/browser/postgres.yml)

# Acquire the lock before forking. Later steps (including cleanup after a failed
# install) wait for the same startup process without polling or racing it.
exec 9>>"$state/lock"
flock -w 150 9
case "$1" in
  start)
    (
      timeout -k 5s 120s "${compose[@]}" up --wait --wait-timeout 70
      touch "$state/ready"
    ) </dev/null >"$state/start.log" 2>&1 &
    ;;
  ready)
    cat "$state/start.log"
    test -f "$state/ready"
    id=$("${compose[@]}" ps -q postgres)
    test "$(docker inspect --format '{{.State.Health.Status}}' "$id")" = healthy
    echo "container=$id" >> "${GITHUB_OUTPUT:?}"
    ;;
  stop)
    "${compose[@]}" down --volumes
    ;;
  *) exit 2 ;;
esac
