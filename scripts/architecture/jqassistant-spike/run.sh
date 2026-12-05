#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
if ! command -v jqassistant >/dev/null 2>&1; then
  echo 'BLOCKED: jQAssistant 2.9.x CLI with Neo4j 5 is required on PATH.' >&2
  exit 2
fi
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
node "$ROOT/scripts/architecture/jqassistant-spike/project.mjs" --root "$ROOT" --out "$WORK"
cd "$WORK"
jqassistant scan -f "$ROOT/app/package.json"
jqassistant analyze
