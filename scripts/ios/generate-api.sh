#!/usr/bin/env bash
# Generates the Swift API with the pinned PyYAML.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

yaml=$PWD/ios/CodexiaTransport/.build/pyyaml-6.0.3
unset PYTHONPATH PYTHONHOME
mkdir -p ios/CodexiaTransport/.build
[[ -x $yaml/bin/python ]] || bash scripts/shared/python-env.sh create python3 "$yaml" PyYAML==6.0.3
PATH="$yaml/bin:$PATH" bash ios/CodexiaTransport/generate.sh
