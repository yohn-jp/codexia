#!/usr/bin/env bash
set -euo pipefail

wait_for_workspace=false
if [[ ${1:-} == --wait-for-workspace ]]; then wait_for_workspace=true; shift; fi
[[ $# == 0 || ( $# == 1 && $1 == --generate-only ) ]] || exit 2
[[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]]
toolchain=scripts/ios/swift-linux-toolchain.json
version=$(jq -er .version "$toolchain")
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
grep -Fxq "Swift version $version (swift-$version-RELEASE)" <<< "$swift_version"
grep -Fxq 'Target: x86_64-unknown-linux-gnu' <<< "$swift_version"

# G5 checks an exact, clean checkout. Only the private toolchain and Python
# environment above may be prepared before the group runner releases it.
if "$wait_for_workspace"; then
  IFS= read -r permission
  [[ "$permission" == workspace-ready ]]
fi

if [[ "${1:-}" == --generate-only ]]; then
  wait "$yaml_pid"
  PATH="$work/yaml/bin:$PATH" ios/CodexiaTransport/generate.sh --check
  git diff --exit-code HEAD -- ios/CodexiaTransport/Package.resolved
  exit 0
fi

# Editor's locked dependency graph can resolve before generated API sources exist.
# The two root packages now run sequentially with one private SwiftPM scratch tree.
# Both packages depend on the same locked transport graph. Reuse SwiftPM's
# scratch tree serially so the Editor test can reuse compiled transport modules.
# The scratch tree belongs only to this isolated runner and is revalidated by\n# SwiftPM against source and resolved dependencies before any test runs.
scratch="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/codexia-swift-build"
swift package --package-path ios/CodexiaEditor --scratch-path "$scratch" --force-resolved-versions resolve &
editor_resolve_pid=$!
wait "$yaml_pid"
PATH="$work/yaml/bin:$PATH" ios/CodexiaTransport/generate.sh --check
wait "$editor_resolve_pid"
swift test --package-path ios/CodexiaTransport --scratch-path "$scratch" --force-resolved-versions --jobs 4
swift test --package-path ios/CodexiaEditor --scratch-path "$scratch" --force-resolved-versions --jobs 4
# A scratch tree shared with another root package can run that package's test bundle instead.
swift test --package-path ios/CodexiaAppCore --scratch-path "$scratch-appcore" --force-resolved-versions --jobs 4
# The Debug fixture that the Simulator tests run against.
CODEXIA_IOS_SCRATCH="$scratch-fixture" CODEXIA_IOS_JOBS=4 bash scripts/ios/test-fixture.sh
git diff --exit-code HEAD -- ios/CodexiaTransport/Package.resolved ios/CodexiaEditor/Package.resolved ios/CodexiaAppCore/Package.resolved
