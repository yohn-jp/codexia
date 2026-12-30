#!/usr/bin/env bash
# Debug fixture (FixtureServer.swift) を生成Clientで検査する。LinuxとmacOSで実行できる。
# 生成APIは呼び出し元 (pnpm ios:fixture と verify-linux-swift.sh) が用意する。
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
if [[ ! -f $root/ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift ]]; then
  echo 'test-fixture: the generated Swift API is missing; run pnpm ios:fixture' >&2
  exit 1
fi

# The fixture target reads the original app source directly.
swift test --package-path "$root/ios" --scratch-path "${CODEXIA_IOS_SCRATCH:-$root/ios/.build}" \
  --force-resolved-versions --filter CodexiaFixtureTests \
  ${CODEXIA_IOS_JOBS:+--jobs "$CODEXIA_IOS_JOBS"}
