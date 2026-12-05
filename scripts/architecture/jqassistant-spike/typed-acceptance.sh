#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
CONTROL="$ROOT/app/src/__codexia_graph_negative__.ts"
[[ ! -e "$CONTROL" ]] || { echo 'BLOCKED: existing negative-control source'; exit 2; }
TMP="$(mktemp -d)"
cleanup() {
  rm -f -- "$CONTROL"
  rm -rf -- "$TMP"
}
trap cleanup EXIT

if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  NODE_BIN="$(find /opt/hostedtoolcache/node -maxdepth 4 -path '*/bin/node' -type f | grep '/24\.' | sort -V | tail -n1)"
  [[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || { echo 'BLOCKED: Node 24 missing'; exit 2; }
  export PATH="$(dirname "$NODE_BIN"):$PATH"
fi

cd "$ROOT"
echo "CONFORMANCE_SOURCE_SHA=$(git rev-parse HEAD)"
python3 -m venv "$TMP/venv"
"$TMP/venv/bin/python" -m pip --disable-pip-version-check install -q \
  -r "$ROOT/scripts/strictdoc/requirements.lock.txt"
mkdir -p "$TMP/strictdoc"
"$TMP/venv/bin/strictdoc" export "$ROOT/docs" \
  --config "$ROOT/scripts/strictdoc/strictdoc_config.py" \
  --formats json --output-dir "$TMP/strictdoc" --no-parallelization
SDOC="$TMP/strictdoc/json/index.json"
[[ -s "$SDOC" ]] || { echo 'BLOCKED: missing official StrictDoc JSON export'; exit 2; }

corepack pnpm@12.21.0 --dir "$ROOT/scripts/architecture" install --frozen-lockfile
LIKEC4="$ROOT/scripts/architecture/node_modules/.bin/likec4"
[[ -x "$LIKEC4" ]] || { echo 'BLOCKED: missing LikeC4 binary'; exit 2; }
"$LIKEC4" validate --max-warnings 0 "$ROOT/docs/architecture/likec4"
"$LIKEC4" export json --pretty --skip-layout \
  -o "$TMP/likec4.json" "$ROOT/docs/architecture/likec4"

# Root tooling owns the existing Babel TypeScript AST parser. The isolated
# LikeC4 workspace install intentionally does not populate root dependencies.
cd "$ROOT"
corepack pnpm@12.21.0 --filter '@codexia/app...' install --frozen-lockfile
node --test "$ROOT/scripts/architecture/jqassistant-spike/graph-conformance.test.mjs"
started=$SECONDS
node "$ROOT/scripts/architecture/jqassistant-spike/graph-conformance.mjs" \
  --root "$ROOT" --strictdoc "$SDOC" --likec4 "$TMP/likec4.json" \
  --out "$TMP/clean.json"
echo "STRUCTURAL_CONFORMANCE_CLEAN_SECONDS=$((SECONDS-started))"
node --input-type=module - "$TMP/clean.json" <<'CHECK'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const r = JSON.parse(await readFile(process.argv[2], 'utf8'));
assert.equal(r.summary.total, 3);
assert.equal(r.summary.conformant, 3);
assert.equal(r.summary.deviation, 0);
assert.equal(r.summary.missing, 0);
for (const id of ['ARCH-WEB-001', 'ARCH-CORE-001', 'ARCH-API-001']) {
  assert.equal(r.results.find(x => x.uid === id)?.status, 'CONFORMANT');
}
assert.ok(r.observationGraph.coverage.sourceFiles > 100);
console.log('STRUCTURAL_CONFORMANCE_CLEAN=PASS');
CHECK

# Mutate only the disposable Actions checkout, after confirming the actual
# original sources already passed. Detect the negative case by its actual
# source location and canonical constraint UID.
cat > "$CONTROL" <<'SOURCE'
import { createPostgresPersistence } from '../../packages/persistence-postgres/src/index.js';
export const __codexiaGraphControl = createPostgresPersistence;
SOURCE
set +e
node "$ROOT/scripts/architecture/jqassistant-spike/graph-conformance.mjs" \
  --root "$ROOT" --strictdoc "$SDOC" --likec4 "$TMP/likec4.json" \
  --out "$TMP/negative.json"
STATUS=$?
set -e
[[ "$STATUS" == 1 ]] || { echo "BLOCKED: expected design violation, got exit $STATUS"; exit 2; }
node --input-type=module - "$TMP/negative.json" <<'CHECK'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const r = JSON.parse(await readFile(process.argv[2], 'utf8'));
const violation = r.results.find(x => x.uid === 'ARCH-WEB-001');
assert.equal(violation?.status, 'DEVIATION');
assert.ok(violation.evidence.some(e =>
  e.sourceFile === 'app/src/__codexia_graph_negative__.ts' && e.line === 1));
assert.equal(r.results.find(x => x.uid === 'ARCH-API-001').status, 'CONFORMANT');
console.log('STRUCTURAL_CONFORMANCE_NEGATIVE=REJECTED');
CHECK
echo 'STRICTDOC_TYPED_GRAPH_END_TO_END=PASS'
