#!/usr/bin/env bash
# Debug fixture (FixtureServer.swift) を生成Clientで検査する。LinuxとmacOSで実行できる。
# 生成APIは呼び出し元 (pnpm ios:fixture と verify-linux-swift.sh) が用意する。
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
if [[ ! -f $root/ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift ]]; then
  echo 'test-fixture: the generated Swift API is missing; run pnpm ios:fixture' >&2
  exit 1
fi

# 毎回同じ場所へコピーし、SwiftPMの差分ビルドを効かせる。
work=$root/ios/CodexiaFixtureTests/.build
if [[ -n ${CODEXIA_IOS_SCRATCH:-} ]]; then work=$CODEXIA_IOS_SCRATCH/CodexiaFixtureTests; fi
stage=$work/package

rm -rf "$stage"
mkdir -p "$stage/Sources/CodexiaFixture"
cp -Rp "$root/ios/CodexiaFixtureTests/Package.swift" "$root/ios/CodexiaFixtureTests/Package.resolved" \
  "$root/ios/CodexiaFixtureTests/Tests" "$stage/"
cp -p "$root/ios/CodexiaApp/Sources/FixtureServer.swift" "$stage/Sources/CodexiaFixture/"

CODEXIA_IOS_ROOT=$root/ios swift test --package-path "$stage" --scratch-path "$work/build" \
  --force-resolved-versions \
  ${CODEXIA_IOS_JOBS:+--jobs "$CODEXIA_IOS_JOBS"} "$@"
