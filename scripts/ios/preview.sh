#!/usr/bin/env bash
# Runs the app with its Debug fixture in the Peach simulator. Peach is an external tool, not a product dependency.
#   preview.sh [peach open options]  Build, run and recompile on every saved edit
#   preview.sh capture <directory>   Save each Debug screen in light and dark
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
export PEACH_UPDATE_CHECK=off
open=(peach open ios/CodexiaApp/CodexiaApp.xcodeproj --device iphone-17 --arg --codexia-fixture-api --no-stream)

if [[ ${1:-} != capture ]]; then
  for arg in "$@"; do
    case "$arg" in
      --stream|--stream=*|--upload-source|--upload-source=*|--no-stream=*)
        echo 'Only local Peach previews are supported.' >&2
        exit 2 ;;
    esac
  done
  bash scripts/ios/generate-api.sh
  exec "${open[@]}" "$@"
fi

[[ $# == 2 ]] || { echo 'capture needs only an output directory.' >&2; exit 2; }
out=$(realpath -m "${2:?capture needs an output directory}")
[[ $out/ != "$PWD"/* ]] || { echo 'Write captures outside the repository.' >&2; exit 2; }
mkdir -p "$out"
[[ -z $(find "$out" -mindepth 1 -maxdepth 1 -print -quit) ]] ||
  { echo 'Capture directory must be empty.' >&2; exit 2; }
(set -o noclobber; : >"$out/peach.log") || exit 2
bash scripts/ios/generate-api.sh

# One temporary, loopback-only bridge isolates capture from the interactive simulator.
port=17668
[[ -z $(ss -H -ltn "sport = :$port") ]] || { echo "Capture bridge port $port is in use." >&2; exit 1; }
bridge= opened= drain= sim=
cleanup() {
  if [[ -n $sim ]]; then peach close --port "$port" --sim "$sim" >/dev/null || true; fi
  for pid in "$opened" "$drain" "$bridge"; do
    if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
peach serve --host 127.0.0.1 --port "$port" >>"$out/peach.log" 2>&1 &
bridge=$!
deadline=$((SECONDS + 30))
until [[ $(ss -H -ltnp "sport = :$port") == *"pid=$bridge,"* ]]; do
  kill -0 "$bridge" 2>/dev/null && ((SECONDS < deadline)) ||
    { echo "Capture bridge did not start. See $out/peach.log" >&2; exit 1; }
  sleep 0.2
done

# `peach open` runs until its own simulator closes. Identify that simulator on the dedicated bridge.
for screen in library outline writing history review knowledge inbox settings reading; do
  exec {log}< <(exec "${open[@]}" --port "$port" --new --ephemeral --theme light --arg --initial-screen --arg "$screen" 2>&1)
  opened=$!
  ready=0
  while IFS= read -r -t 900 line <&"$log"; do
    printf '%s\n' "$line" >>"$out/peach.log"
    [[ $line == *'watching '* ]] && { ready=1; break; }
  done
  ((ready)) || { echo "Peach did not open $screen. See $out/peach.log" >&2; exit 1; }
  cat <&"$log" >>"$out/peach.log" &
  drain=$!
  sim=$(peach list --all --port "$port" --json | node -e '
    const sims = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (sims.length !== 1 || typeof sims[0].id !== "string" || !sims[0].id) process.exit(1);
    process.stdout.write(sims[0].id);
  ')
  for theme in light dark; do
    peach settings --port "$port" --sim "$sim" --theme "$theme" >/dev/null
    peach wait --port "$port" --sim "$sim" selector 読み込んでいます --gone --max-ms 60000 --timeout 65000 >/dev/null
    peach wait --port "$port" --sim "$sim" idle >/dev/null
    peach screenshot --port "$port" --sim "$sim" --no-shell --output "$out/$screen-$theme.png" >/dev/null
  done
  peach close --port "$port" --sim "$sim" >/dev/null
  sim=
  wait "$drain"
  drain=
  wait "$opened" || true
  opened=
  exec {log}<&-
done
git rev-parse HEAD >"$out/source.txt"
git status --porcelain -- ios >>"$out/source.txt"
echo "$out"
