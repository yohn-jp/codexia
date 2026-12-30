#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in ""|--check) ;; *) exit 2 ;; esac
package=$(cd "$(dirname "$0")" && pwd)
workspace=$(cd "$package/../.." && pwd)
contract="$workspace/packages/http-contract/openapi/codexia.openapi.yaml"
sources="$package/Sources/CodexiaAPI/Generated"
swift_package="$workspace/ios"
swift_scratch="${CODEXIA_IOS_SCRATCH:-$swift_package/.build}"
mkdir -p "$swift_package/.build"
scratch=$(mktemp -d "$swift_package/.build/codexia-generate.XXXXXXXX")
trap 'wait; rm -rf "$scratch"' EXIT

# Build the locked executable while TypeSpec prepares its input.
swift build --package-path "$swift_package" --scratch-path "$swift_scratch" --force-resolved-versions --jobs 4 --product swift-openapi-generator &
generator_pid=$!

(cd "$workspace" && pnpm --filter @codexia/http-contract generate:openapi)
python3 "$package/normalize-openapi.py" "$contract" "$scratch/openapi.yaml" "$scratch/expected"

wait "$generator_pid"
bin_path=$(swift build --package-path "$swift_package" --scratch-path "$swift_scratch" --force-resolved-versions --show-bin-path)
generate() {
  mkdir "$1"
  "$bin_path/swift-openapi-generator" generate \
    "$scratch/openapi.yaml" --config "$package/openapi-generator-config.yaml" --output-directory "$1"
  python3 "$package/check-operation-manifest.py" "$scratch/expected" \
    "$1/Types+Operations.swift" "$1/Client.swift"
}

if [[ "${1:-}" == --check ]]; then
  generate "$scratch/repeat" &
  repeat_pid=$!
fi
generate "$scratch/source"
if [[ "${1:-}" == --check ]]; then
  wait "$repeat_pid"
  diff -ru "$scratch/source" "$scratch/repeat"
fi

# Replace only the generator-owned directory after all requested checks pass.
if [[ -d "$sources" ]] && diff -qr "$sources" "$scratch/source" >/dev/null; then
  exit 0
fi
if [[ -d "$sources" ]]; then mv "$sources" "$scratch/previous"; fi
if ! mv "$scratch/source" "$sources"; then
  if [[ -d "$scratch/previous" ]]; then mv "$scratch/previous" "$sources"; fi
  exit 1
fi
