#!/usr/bin/env bash
# Generates the Swift API with the pinned PyYAML, unless it is already newer than its inputs.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

client=ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift
if [[ -f $client ]]; then
  newer=$(find packages/http-contract/src packages/http-contract/scripts ios/CodexiaTransport/generate.sh \
    ios/CodexiaTransport/normalize-openapi.py ios/CodexiaTransport/openapi-generator-config.yaml -newer "$client")
  [[ -n $newer ]] || exit 0
fi

yaml=$PWD/ios/CodexiaTransport/.build/pyyaml-6.0.3
unset PYTHONPATH PYTHONHOME
[[ -x $yaml/bin/python ]] || bash scripts/shared/python-env.sh create python3 "$yaml" PyYAML==6.0.3
PATH="$yaml/bin:$PATH" bash ios/CodexiaTransport/generate.sh
