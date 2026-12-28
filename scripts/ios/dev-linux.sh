#!/usr/bin/env bash
# Swift checks on Linux. The clean certification remains verify-linux-swift.sh.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

case ${1:-} in
  check)
    # Syntax only, also for the SwiftUI sources that Linux cannot compile. One file per invocation.
    find ios \( -name .build -o -name Generated \) -prune -o -type f -name '*.swift' -print0 |
      xargs -0 -n1 swiftc -frontend -parse
    core=ios/CodexiaAppCore/Sources
    [[ -d $core ]] || { echo "dev-linux: $core is missing" >&2; exit 1; }
    found=0
    grep -rnE --include='*.swift' \
      '^[[:space:]]*(@[A-Za-z_]+(\([^)]*\))?[[:space:]]+)*((public|package|internal|fileprivate|private)[[:space:]]+)?import[[:space:]]+((typealias|struct|class|enum|protocol|let|var|func)[[:space:]]+)?(SwiftUI|UIKit|Combine|Security)([^A-Za-z0-9_]|$)' \
      "$core" >&2 || found=$?
    [[ $found -eq 1 ]] || { echo 'dev-linux: CodexiaAppCore must not import SwiftUI, UIKit, Combine or Security' >&2; exit 1; }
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
