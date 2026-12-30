#!/usr/bin/env bash
set -euo pipefail

wait_for_workspace=false
if [[ ${1:-} == --wait-for-workspace ]]; then wait_for_workspace=true; shift; fi
[[ $# == 0 || ( $# == 1 && $1 == --generate-only ) ]] || exit 2
[[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]]
toolchain=scripts/ios/swift-linux-toolchain.json
version_line=$(jq -er .versionLine "$toolchain")
# The workflow verifies and mounts the fixed Swift SquashFS before the task.
# Keep the mount path stable for SwiftPM's build cache; only private task data is writable.
: "${RUNNER_TEMP:?runner temporary directory required}"
swift_mount="$RUNNER_TEMP/swift-mounted"
findmnt --mountpoint "$swift_mount" --types squashfs --options ro,nodev,nosuid >/dev/null
swift_bin="$swift_mount/usr/bin"
work="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/codexia-swift-runtime"
[[ ! -e "$work" ]]
mkdir -m 700 "$work"
trap 'wait; rm -rf -- "$work"' EXIT

# Prepare the private Python environment while G5 owns the checkout.
bash scripts/shared/python-env.sh create python3 "$work/yaml" PyYAML==6.0.3 &
yaml_pid=$!

export PATH="$swift_bin:$PATH"
swift_version=$("$swift_bin/swift" --version)
printf '%s\n' "$swift_version"
grep -Fxq "$version_line" <<< "$swift_version"
grep -Fxq 'Target: x86_64-unknown-linux-gnu' <<< "$swift_version"

# G5 checks an exact, clean checkout. Only the mounted compiler check and private
# Python environment above may be prepared before the group runner releases it.
if "$wait_for_workspace"; then
  IFS= read -r permission
  [[ "$permission" == workspace-ready ]]
fi

# Build products may be shared within this job; package graphs and test bundles may not.
# The CAS is private, disposable and never included in the cross-run Actions cache.
mkdir -m 700 "$work/build-cache"
cache_flags=(--enable-build-caching --build-cache-path "$work/build-cache" --enable-build-cache-prefix-mapping --enable-build-cache-diagnostic-remarks)

if [[ "${1:-}" == --generate-only ]]; then
  wait "$yaml_pid"
  PATH="$work/yaml/bin:$PATH" ios/CodexiaTransport/generate.sh --check "${cache_flags[@]}"
  git diff --exit-code HEAD -- ios/CodexiaTransport/Package.resolved
  exit 0
fi

# Resolve the locked Editor graph while API generation runs; every package has
# its own scratch tree. SwiftPM's CAS, not another root's build plan, reuses compilation.
scratch="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/codexia-swift-build"
swift package --package-path ios/CodexiaEditor --scratch-path "$scratch-editor" --force-resolved-versions resolve &
editor_resolve_pid=$!
wait "$yaml_pid"
PATH="$work/yaml/bin:$PATH" ios/CodexiaTransport/generate.sh --check --scratch-path "$scratch" "${cache_flags[@]}"
wait "$editor_resolve_pid"
swift test --package-path ios/CodexiaTransport --scratch-path "$scratch" --force-resolved-versions --jobs 4 "${cache_flags[@]}"
swift test --package-path ios/CodexiaEditor --scratch-path "$scratch-editor" --force-resolved-versions --jobs 4 "${cache_flags[@]}"
# A scratch tree shared with another root package can run that package's test bundle instead.
swift test --package-path ios/CodexiaAppCore --scratch-path "$scratch-appcore" --force-resolved-versions --jobs 4 "${cache_flags[@]}"
# The Debug fixture that the Simulator tests run against.
CODEXIA_IOS_SCRATCH="$scratch-fixture" CODEXIA_IOS_JOBS=4 bash scripts/ios/test-fixture.sh "${cache_flags[@]}"
git diff --exit-code HEAD -- ios/CodexiaTransport/Package.resolved ios/CodexiaEditor/Package.resolved ios/CodexiaAppCore/Package.resolved
