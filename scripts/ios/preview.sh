#!/usr/bin/env bash
# Runs the app with its Debug fixture in the Peach simulator. Peach is an external tool, not a product dependency.
#   preview.sh [peach open options]  Build, run and recompile on every saved edit
#   preview.sh capture <directory>   Save each Debug screen in light and dark
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
export PEACH_UPDATE_CHECK=off
open=(peach open ios/CodexiaApp/CodexiaApp.xcodeproj --device iphone-17 --arg --codexia-fixture-api)

if [[ ${1:-} != capture ]]; then
  bash scripts/ios/generate-api.sh
  exec "${open[@]}" "$@"
fi

out=$(realpath -m "${2:?capture needs an output directory}")
[[ $out/ != "$PWD"/* ]] || { echo 'Write captures outside the repository.' >&2; exit 2; }
mkdir -p "$out"
bash scripts/ios/generate-api.sh

# `peach open` keeps running until its simulator closes, so read up to its ready line and drain the rest.
for screen in library outline writing history review knowledge settings reading; do
  exec {log}< <("${open[@]}" --new --ephemeral --theme light --arg --initial-screen --arg "$screen" 2>&1)
  opened=$!
  ready=0
  while IFS= read -r -t 900 line <&"$log"; do
    printf '%s\n' "$line" >>"$out/peach.log"
    [[ $line == *'watching '* ]] && { ready=1; break; }
  done
  ((ready)) || { echo "Peach did not open $screen. See $out/peach.log" >&2; exit 1; }
  cat <&"$log" >>"$out/peach.log" &
  drain=$!
  for theme in light dark; do
    peach settings --theme "$theme" >/dev/null
    peach wait selector 読み込んでいます --gone --max-ms 60000 --timeout 65000 >/dev/null
    peach wait idle >/dev/null
    peach screenshot --no-shell --output "$out/$screen-$theme.png" >/dev/null
  done
  peach close >/dev/null
  wait "$drain"
  wait "$opened" || true
  exec {log}<&-
done
git rev-parse HEAD >"$out/source.txt"
git status --porcelain -- ios >>"$out/source.txt"
echo "$out"
