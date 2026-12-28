#!/usr/bin/env bash
# Linux-side iOS development checks. Formal clean certification remains verify-linux-swift.sh.
set -euo pipefail

usage() {
  echo 'Usage: bash scripts/ios/dev-linux.sh check|test|fixture' >&2
  exit 2
}
[[ $# -eq 1 ]] || usage
command=$1
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

require() {
  command -v "$1" >/dev/null || { echo "dev-linux: $1 is not on PATH" >&2; exit 2; }
}

check() {
  require swiftc
  local sources=() listing
  # A file, not a process substitution: a failed enumeration must fail the check.
  listing=$(mktemp)
  find ios \( -name .build -o -name Generated \) -prune -o -type f -name '*.swift' -print0 >"$listing" || {
    rm -f "$listing"
    echo 'dev-linux: could not enumerate the Swift sources under ios/' >&2
    exit 1
  }
  mapfile -d '' sources <"$listing"
  rm -f "$listing"
  [[ ${#sources[@]} -gt 0 ]] || { echo 'dev-linux: no Swift sources under ios/' >&2; exit 1; }
  # One file per invocation so that script entrypoints with a hashbang parse as main files.
  local source status=0
  for source in "${sources[@]}"; do
    swiftc -frontend -parse "$source" || status=$?
  done
  [[ $status -eq 0 ]] || exit "$status"

  local core=ios/CodexiaAppCore/Sources
  [[ -d $core ]] || { echo "dev-linux: $core is missing" >&2; exit 1; }
  grep -rnE --include='*.swift' \
    '^[[:space:]]*(@[A-Za-z_]+(\([^)]*\))?[[:space:]]+)*((public|package|internal|fileprivate|private)[[:space:]]+)?import[[:space:]]+((typealias|struct|class|enum|protocol|let|var|func)[[:space:]]+)?(SwiftUI|UIKit|Combine|Security)([^A-Za-z0-9_]|$)' \
    "$core" >&2 || status=$?
  case $status in
    0) echo 'dev-linux: CodexiaAppCore must not import SwiftUI, UIKit, Combine or Security' >&2; exit 1 ;;
    1) ;;
    *) exit "$status" ;;
  esac
  echo "Parsed ${#sources[@]} Swift files and checked CodexiaAppCore imports. No type checking was performed."
}

# Every command is chained: a single unreadable input must make the digest unavailable.
input_digest() {
  local contract=packages/http-contract package=ios/CodexiaTransport
  {
    swiftc --version 2>&1 &&
      node --version &&
      pnpm --version &&
      python3 --version &&
      python3 -c 'import yaml; print(yaml.__version__)' &&
      find "$contract/src" "$contract/scripts" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum &&
      sha256sum "$contract/package.json" "$contract/tspconfig.yaml" \
        package.json pnpm-lock.yaml pnpm-workspace.yaml node_modules/.pnpm/lock.yaml \
        "$package/Package.swift" "$package/Package.resolved" "$package/generate.sh" \
        "$package/normalize-openapi.py" "$package/check-operation-manifest.py" \
        "$package/openapi-generator-config.yaml"
  } | sha256sum
}

output_digest() {
  local sources=ios/CodexiaTransport/Sources/CodexiaAPI/Generated
  [[ -f $sources/Client.swift ]] &&
    find "$sources" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum
}

# generate.sh imports PyYAML: only the pinned environment is used, whatever python3 already has.
use_pinned_yaml() {
  local env="$PWD/ios/CodexiaTransport/.build/pyyaml-6.0.3"
  unset PYTHONPATH PYTHONHOME
  if ! "$env/bin/python" -c 'import sys, yaml; sys.exit(yaml.__version__ != "6.0.3")' >/dev/null 2>&1; then
    rm -rf "$env"
    bash scripts/shared/python-env.sh create python3 "$env" PyYAML==6.0.3
  fi
  PATH="$env/bin:$PATH"
}

ensure_generated() {
  use_pinned_yaml
  local stamp=ios/CodexiaTransport/.build/codexia-generated.stamp inputs outputs
  inputs=$(input_digest) || inputs=
  outputs=$(output_digest) || outputs=
  if [[ -n $inputs && -n $outputs && -f $stamp && $(<"$stamp") == "$inputs $outputs" ]]; then
    echo 'Reusing generated Swift API (inputs, tools and outputs are unchanged).'
    return
  fi
  echo 'Generating Swift API.'
  rm -f "$stamp"
  bash ios/CodexiaTransport/generate.sh
  outputs=$(output_digest) || { echo 'dev-linux: generate.sh produced no Swift API' >&2; exit 1; }
  if [[ -n $inputs ]]; then echo "$inputs $outputs" >"$stamp"; fi
}

# Serialize writers of this worktree's generated sources and SwiftPM scratch directories.
lock_worktree() {
  require flock
  mkdir -p ios/CodexiaTransport/.build
  exec 9>ios/CodexiaTransport/.build/codexia-dev.lock
  flock 9
}

run_tests() {
  require swift
  lock_worktree
  ensure_generated
  local package scratch worktree
  # An external scratch is shared between worktrees, so each gets its own tree in it.
  worktree=$(printf %s "$PWD" | sha256sum | cut -c1-16)
  for package in CodexiaTransport CodexiaEditor CodexiaAppCore; do
    # One scratch per package: a shared tree can run another package's test bundle.
    scratch="ios/$package/.build"
    if [[ -n ${CODEXIA_IOS_SCRATCH:-} ]]; then scratch="$CODEXIA_IOS_SCRATCH/$worktree/$package"; fi
    swift test --package-path "ios/$package" --scratch-path "$scratch" --force-resolved-versions \
      ${CODEXIA_IOS_JOBS:+--jobs "$CODEXIA_IOS_JOBS"}
  done
}

run_fixture() {
  local script=scripts/ios/test-fixture.sh
  [[ -f $script ]] || { echo "dev-linux: $script is missing; the fixture tests did not run" >&2; exit 1; }
  require swift
  lock_worktree
  ensure_generated
  bash "$script"
}

case $command in
  check) check ;;
  test) run_tests ;;
  fixture) run_fixture ;;
  *) usage ;;
esac
