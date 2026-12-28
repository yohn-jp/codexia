#!/usr/bin/env bash
# Debug fixture (FixtureServer.swift) を生成Clientで検査する。LinuxとmacOSで実行できる。
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
# 毎回同じ場所へコピーし、SwiftPMの差分ビルドを効かせる。worktreeごとに分ける。
work=${CODEXIA_FIXTURE_SCRATCH:-${TMPDIR:-/tmp}/codexia-fixture-$(printf %s "$root" | cksum | cut -d' ' -f1)}
stage=$work/package

if [[ ! -f $root/ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift ]]; then
  bash "$root/ios/CodexiaTransport/generate.sh"
fi

rm -rf "$stage"
mkdir -p "$stage/Sources/CodexiaFixture"
cp -Rp "$root/ios/CodexiaFixtureTests/Package.swift" "$root/ios/CodexiaFixtureTests/Package.resolved" \
  "$root/ios/CodexiaFixtureTests/Tests" "$stage/"
cp -p "$root/ios/CodexiaApp/Sources/FixtureServer.swift" "$stage/Sources/CodexiaFixture/"

CODEXIA_IOS_ROOT=$root/ios swift test --package-path "$stage" --scratch-path "$work/build" \
  --force-resolved-versions --jobs "${CODEXIA_SWIFT_JOBS:-4}"
