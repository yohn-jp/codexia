#!/usr/bin/env bash
# Debug fixture (FixtureServer.swift) を生成Clientで検査する。LinuxとmacOSで実行できる。
# 生成APIの鮮度判定と同時実行の排他は呼び出し元の dev-linux.sh (pnpm ios:fixture) が担う。
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
if [[ ! -f $root/ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift ]]; then
  echo 'test-fixture: the generated Swift API is missing; run pnpm ios:fixture' >&2
  exit 1
fi

# 毎回同じ場所へコピーし、SwiftPMの差分ビルドを効かせる。
work=$root/ios/CodexiaFixtureTests/.build
if [[ -n ${CODEXIA_IOS_SCRATCH:-} ]]; then
  # 外部の作業場所はworktree間で共有されるため、worktreeごとに分ける。
  work=$CODEXIA_IOS_SCRATCH/$(printf %s "$root" | sha256sum | cut -c1-16)/CodexiaFixtureTests
fi
stage=$work/package

rm -rf "$stage"
mkdir -p "$stage/Sources/CodexiaFixture"
cp -Rp "$root/ios/CodexiaFixtureTests/Package.swift" "$root/ios/CodexiaFixtureTests/Package.resolved" \
  "$root/ios/CodexiaFixtureTests/Tests" "$stage/"
cp -p "$root/ios/CodexiaApp/Sources/FixtureServer.swift" "$stage/Sources/CodexiaFixture/"

CODEXIA_IOS_ROOT=$root/ios swift test --package-path "$stage" --scratch-path "$work/build" \
  --force-resolved-versions \
  ${CODEXIA_IOS_JOBS:+--jobs "$CODEXIA_IOS_JOBS"}
