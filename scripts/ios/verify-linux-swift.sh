#!/usr/bin/env bash
set -euo pipefail

wait_for_workspace=false
if [[ ${1:-} == --wait-for-workspace ]]; then wait_for_workspace=true; shift; fi
[[ $# == 0 || ( $# == 1 && $1 == --generate-only ) ]] || exit 2
[[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]]
toolchain=scripts/ios/swift-linux-toolchain.json
version_line=$(jq -er .versionLine "$toolchain")
url=$(jq -er .url "$toolchain")
sha256=$(jq -er .sha256 "$toolchain")
# A stable toolchain and scratch location is required for SwiftPM build cache reuse.
# The runner is disposable; refuse pre-existing toolchain paths instead of reusing unverified binaries.
work="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/codexia-swift-runtime"
[[ ! -e "$work" ]]
mkdir -m 700 "$work"
trap 'wait; rm -rf -- "$work"' EXIT

# The Python generator environment and Swift archive are independent.
bash scripts/shared/python-env.sh create python3 "$work/yaml" PyYAML==6.0.3 &
yaml_pid=$!

curl --fail --location --silent --show-error --retry 2 --connect-timeout 10 --max-time 480 \
  "$url" --output "$work/swift.tar.gz"
printf '%s  %s\n' "$sha256" "$work/swift.tar.gz" | sha256sum --check --strict
tar -xzf "$work/swift.tar.gz" -C "$work" --strip-components=1
rm "$work/swift.tar.gz"
export PATH="$work/usr/bin:$PATH"
swift_version=$(swift --version)
printf '%s\n' "$swift_version"
grep -Fxq "$version_line" <<< "$swift_version"
grep -Fxq 'Target: x86_64-unknown-linux-gnu' <<< "$swift_version"

# G5 checks an exact, clean checkout. Only the private toolchain and Python
# environment above may be prepared before the group runner releases it.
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
