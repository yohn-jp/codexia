#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMP="$(mktemp -d)"
CONTROL="$ROOT/app/src/__codexia_jqa_negative_control__.ts"
REPORT="$ROOT/app/.reports/jqa/ts-output.json"
[[ ! -e "$CONTROL" ]] || { echo 'BLOCKED: control path already exists'; exit 2; }
[[ ! -e "$REPORT" ]] || { echo 'BLOCKED: existing LCE report would be overwritten'; exit 2; }
cleanup() {
  rm -f -- "$CONTROL" "$REPORT"
  rm -rf -- "$TMP"
}
trap cleanup EXIT

if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  NODE_BIN="$(find /opt/hostedtoolcache/node -maxdepth 4 -path '*/bin/node' -type f | grep '/24\.' | sort -V | tail -n1)"
  [[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || { echo 'BLOCKED: Node 24 not found on runner'; exit 2; }
  export PATH="$(dirname "$NODE_BIN"):$PATH"
fi

echo "SOURCE_SHA=$(git -C "$ROOT" rev-parse HEAD)"
node --version
java -version
node --test "$ROOT/scripts/architecture/jqassistant-spike/project.test.mjs"
command -v corepack >/dev/null || { echo 'BLOCKED: corepack not found'; exit 2; }
cd "$ROOT"
corepack pnpm@12.21.0 --filter '@codexia/app...' install --frozen-lockfile

mkdir -p "$TMP/lce"
npm install --prefix "$TMP/lce" --no-save --ignore-scripts --no-audit --no-fund '@jqassistant/ts-lce@1.4.4'
LCE="$TMP/lce/node_modules/.bin/jqa-ts-lce"
[[ -x "$LCE" ]] || { echo 'BLOCKED: LCE binary missing'; exit 2; }

JQA_VERSION=2.9.1
ARTIFACT=jqassistant-commandline-neo4jv5
URL="https://repo.maven.apache.org/maven2/com/buschmais/jqassistant/cli/$ARTIFACT/$JQA_VERSION/$ARTIFACT-$JQA_VERSION-distribution.zip"
curl --fail --location --silent --show-error "$URL" --output "$TMP/jqassistant.zip"
unzip -q "$TMP/jqassistant.zip" -d "$TMP/tools"
JQA="$(find "$TMP/tools" -path '*/bin/jqassistant' -type f -print -quit)"
[[ -n "$JQA" ]] || { echo 'BLOCKED: jQAssistant commandline not found'; exit 2; }
chmod +x "$JQA"

run_lce() {
  local label="$1"
  local started=$SECONDS
  "$LCE" "$ROOT/app" --debug >"$TMP/$label-lce.log" 2>&1 || {
    cat "$TMP/$label-lce.log"
    exit 2
  }
  if grep -q 'Error occurred while processing file:' "$TMP/$label-lce.log"; then
    echo "BLOCKED: TypeScript LCE silently swallowed file exceptions ($label)" >&2
    grep -A 5 'Error occurred while processing file:' "$TMP/$label-lce.log" >&2
    exit 2
  fi
  [[ -s "$ROOT/app/.reports/jqa/ts-output.json" ]] || { echo 'BLOCKED: LCE returned no graph data'; exit 2; }
  CODEXIA_JQA_CONTROL="$label" node "$ROOT/scripts/architecture/jqassistant-spike/project.mjs" \
    --root "$ROOT" --audit "$ROOT/app/.reports/jqa/ts-output.json"
  mkdir -p "$TMP/$label"
  cp "$ROOT/app/.reports/jqa/ts-output.json" "$TMP/$label/ts-output.json"
  node "$ROOT/scripts/architecture/jqassistant-spike/project.mjs" --root "$ROOT" --out "$TMP/$label"
  cat > "$TMP/$label/.jqassistant.yml" <<'CONFIG'
jqassistant:
  plugins:
    - group-id: org.jqassistant.plugin.typescript
      artifact-id: jqassistant-typescript-plugin
      version: 1.4.4
  scan:
    include:
      files:
        - typescript:project::ts-output.json
CONFIG
  echo "TS_LCE_${label}_SECONDS=$((SECONDS-started))"
}

run_jqa() {
  local label="$1"
  local started=$SECONDS
  cd "$TMP/$label"
  "$JQA" scan >"$TMP/$label-scan.log" 2>&1 || { cat "$TMP/$label-scan.log"; exit 2; }
  set +e
  "$JQA" analyze >"$TMP/$label-analyze.log" 2>&1
  local status=$?
  set -e
  echo "JQA_${label}_SECONDS=$((SECONDS-started))"
  echo "JQA_${label}_EXIT=$status"
  grep -E 'codexia:|NoDirectPersistence|violation|Violations|ERROR' "$TMP/$label-analyze.log" || :
  if [[ "$label" == clean ]]; then
    if ((status != 0)); then cat "$TMP/$label-analyze.log"; exit 1; fi
    if ! grep -Fq "Validating constraint 'codexia:NoDirectPersistenceFromWeb'" "$TMP/$label-analyze.log"; then
      echo 'BLOCKED: clean analysis did not execute the required constraint'
      cat "$TMP/$label-analyze.log"
      exit 2
    fi
    echo 'JQA_CLEAN=PASS'
  else
    if ((status == 0)); then
      echo 'FAIL: actual jQAssistant accepted the injected forbidden dependency'
      cat "$TMP/$label-analyze.log"
      exit 1
    fi
    if ! grep -Fq 'Constraint Violation' "$TMP/$label-analyze.log" ||
       ! grep -Fq 'Constraint: codexia:NoDirectPersistenceFromWeb' "$TMP/$label-analyze.log" ||
       ! grep -Fq 'RequirementUID=REQ-DATA-001' "$TMP/$label-analyze.log" ||
       ! grep -Fq 'SourceFile=' "$TMP/$label-analyze.log" ||
       ! grep -Fq '__codexia_jqa_negative_control__.ts' "$TMP/$label-analyze.log" ||
       ! grep -Fq 'ForbiddenTarget=' "$TMP/$label-analyze.log"; then
      echo 'BLOCKED: no independent jQAssistant violation rows for injected TypeScript source'
      cat "$TMP/$label-analyze.log"
      exit 2
    fi
    echo 'JQA_NEGATIVE_CONTROL=REJECTED'
  fi
  cd "$ROOT"
}

run_lce clean
run_jqa clean

# Inject an actually referenced TypeScript symbol using a relative specifier
# to the existing Postgres implementation. No package manifest is changed.
cat > "$CONTROL" <<'SOURCE'
import { createPostgresPersistence } from '../../packages/persistence-postgres/src/index.js';
export const __codexiaArchitectureControl = createPostgresPersistence;
SOURCE

run_lce negative
run_jqa negative
echo 'STRICTDOC_JQASSISTANT_E2E=PASS'
