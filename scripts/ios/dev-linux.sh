#!/usr/bin/env bash
# Swift checks on Linux. The clean certification remains verify-linux-swift.sh.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

case ${1:-} in
  check)
    # Syntax only, also for the SwiftUI sources that Linux cannot compile. One file per invocation.
    find ios \( -name .build -o -name Generated \) -prune -o -type f -name '*.swift' -print0 |
      xargs -0 -n1 swiftc -frontend -parse
    ;;
  test)
    bash scripts/ios/generate-api.sh
    for package in CodexiaTransport CodexiaEditor CodexiaAppCore; do
      swift test --package-path "ios/$package" --force-resolved-versions
    done
    ;;
  fixture)
    bash scripts/ios/generate-api.sh
    bash scripts/ios/test-fixture.sh
    ;;
  *)
    echo 'Usage: bash scripts/ios/dev-linux.sh check|test|fixture' >&2
    exit 2
    ;;
esac
