#!/usr/bin/env bash
# aptの通常の候補選択と署名・digest検証を使用し、取得結果を認定済みパッケージと照合する。
set -euo pipefail

source_url="$1"
expected_deb="$2"
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
identity="$(node "$repo_root/scripts/deployment/package/apt-identity.mjs")"
read -r package architecture _ <<< "$identity"
official_sources="$repo_root/deploy/apt/codexia.sources"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
chmod 0755 "$work"
mkdir -p "$work/state/lists/partial" "$work/cache/archives/partial"
case "$source_url" in
  --official)
    sources="$official_sources"
    ;;
  file:*)
    sources="$work/codexia.sources"
    awk -v uri="$source_url" '/^URIs: / { $0 = "URIs: " uri } { print }' "$official_sources" > "$sources"
    ;;
  *)
    echo '使用法: check-apt-repo.sh <file:URL|--official> <expected-deb>' >&2
    exit 2
    ;;
esac
options=(-o Dir::Etc::sourcelist="$sources" -o Dir::Etc::sourceparts=/dev/null
         -o Dir::State="$work/state" -o Dir::Cache="$work/cache"
         -o Dir::State::status=/dev/null -o "APT::Architecture=$architecture"
         -o APT::Update::Error-Mode=any)
apt-get "${options[@]}" update
(cd "$work" && apt-get "${options[@]}" download "$package")
cmp "$work/${expected_deb##*/}" "$expected_deb"
