#!/usr/bin/env bash
# Isolated comparison only. Never accepts an existing database or deployment credentials.
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
comparison="$root/packages/persistence-postgres/tests/pgschema-comparison"
package="$root/packages/persistence-postgres"
image=$(node -p 'require(process.argv[1]).postgresImage' "$package/tests/db-contract/toolchain.json")
pin=f8f45f8f64a1c6d8df73019566d9bb81f6139b49
[[ $(uname -s) == Linux ]] || { echo 'Linux with local Docker required' >&2; exit 1; }
[[ -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]] || { echo 'Explicit Docker overrides are not supported' >&2; exit 1; }
endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
[[ $endpoint == unix://* ]] || { echo 'Local Docker required' >&2; exit 1; }
[[ $image =~ @sha256:[a-f0-9]{64}$ ]] || { echo 'PostgreSQL image must be digest-pinned' >&2; exit 1; }
if [[ -n ${CODEXIA_CI_REPORT_DIR:-} ]]; then
  mkdir -p "$CODEXIA_CI_REPORT_DIR"
  report=$(mktemp -d "$(cd "$CODEXIA_CI_REPORT_DIR" && pwd)/pgschema-comparison.XXXXXXXX")
else
  report=$(mktemp -d)
fi
container=''
cleanup() {
  rm -rf -- "$report/bin"
  if [[ -n $container ]]; then docker rm -fv "$container" >/dev/null; fi
}
trap cleanup EXIT
echo "Comparison evidence: $report"
mkdir "$report/bin"
# Pin the exact evaluated source commit; module downloads are build-time only.
GOTOOLCHAIN=go1.24.7 GOWORK=off GOBIN="$report/bin" CGO_ENABLED=0 \
  go install "github.com/pgplex/pgschema@$pin"
go version -m "$report/bin/pgschema" > "$report/pgschema-build.txt"
git -C "$root" rev-parse HEAD > "$report/source.txt"

container=$(docker run --detach --network none --env POSTGRES_HOST_AUTH_METHOD=trust "$image" -c listen_addresses='')
for attempt in $(seq 1 60); do
  if docker exec "$container" sh -c '[ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q -U postgres'; then break; fi
  sleep 1
done
docker exec "$container" sh -c '[ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q -U postgres'
docker cp "$report/bin/pgschema" "$container:/tmp/pgschema"
docker cp "$comparison/schema" "$container:/tmp/codexia-schema"
db() { docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d "$@"; }
for database in baseline candidate plan_db; do
  db postgres -c "CREATE DATABASE $database"
done
schemas=(public codexia_job_history codexia_activity codexia_speaker_state codexia_backup)
plan() {
  local target=$1 schema=$2 file=$3 name=$4
  docker exec -w /tmp "$container" /tmp/pgschema plan \
    --host /var/run/postgresql --port 5432 --db "$target" --user postgres --sslmode disable \
    --schema "$schema" --file "$file" --plan-host /var/run/postgresql --plan-port 5432 \
    --plan-db plan_db --plan-user postgres --plan-sslmode disable --output-json "/tmp/$name.json" \
    >"$report/$name.log" 2>&1 || { cat "$report/$name.log" >&2; return 1; }
  docker cp "$container:/tmp/$name.json" "$report/$name.json"
  node -e 'const p=require(process.argv[1]); if(!/^[a-f0-9]{64}$/.test(p.source_fingerprint?.hash ?? "")) throw Error("missing source fingerprint"); console.log(JSON.stringify({plan:process.argv[2],groups:(p.groups??[]).length,steps:(p.groups??[]).flatMap(g=>g.steps??[]).length}));' "$report/$name.json" "$name"
}
apply() {
  local target=$1 schema=$2 name=$3
  docker exec -w /tmp "$container" /tmp/pgschema apply \
    --host /var/run/postgresql --port 5432 --db "$target" --user postgres --sslmode disable \
    --schema "$schema" --plan "/tmp/$name.json" --auto-approve --lock-timeout 5s \
    >"$report/$name.apply.log" 2>&1 || { cat "$report/$name.apply.log" >&2; return 1; }
}
no_diff() {
  node -e 'const p=require(process.argv[1]); if((p.groups ?? []).some(g=>g.steps?.some(s=>s.sql?.trim()))) throw Error("nonempty plan");' "$report/$1.json"
}
start=$(date +%s%N)
# Same effective DDL as the existing migration runner, without release-ledger bookkeeping.
cat "$package"/migrations/[0-9]*.sql | db baseline --single-transaction >"$report/baseline.log"
db baseline < "$root/deploy/backup/operational-schema.sql" >>"$report/baseline.log"
echo "$((($(date +%s%N)-start)/1000000))" > "$report/baseline-ms.txt"

start=$(date +%s%N)
# Provision schema containers / cluster roles separately from table and column ACLs.
for schema in "${schemas[@]:1}"; do db candidate -c "CREATE SCHEMA $schema"; done
db candidate <<'SQL'
REVOKE ALL ON SCHEMA codexia_backup FROM PUBLIC;
GRANT USAGE ON SCHEMA codexia_backup TO codexia_backup_api, codexia_backup_executor;
GRANT CONNECT ON DATABASE candidate TO codexia_backup_api, codexia_backup_executor;
SQL
for schema in "${schemas[@]}"; do
  plan candidate "$schema" "/tmp/codexia-schema/$schema.sql" "$schema-fresh"
  apply candidate "$schema" "$schema-fresh"
done
db candidate -c 'INSERT INTO codexia_backup.state DEFAULT VALUES'
echo "$((($(date +%s%N)-start)/1000000))" > "$report/candidate-ms.txt"

# Independent PostgreSQL dump including ownership and table/column grants, not the planner's IR.
# Remove only pg_dump's randomized session restriction token.
for database in baseline candidate; do
  docker exec "$container" pg_dump -U postgres --schema-only \
    --schema=public --schema=codexia_job_history --schema=codexia_activity \
    --schema=codexia_speaker_state --schema=codexia_backup "$database" |
    sed -E '/^\\(un)?restrict /d' > "$report/$database.sql"
done
diff -u "$report/baseline.sql" "$report/candidate.sql" > "$report/schema.diff" || {
  echo "Schema dump differs; inspect $report/schema.diff" >&2; exit 1;
}
for schema in "${schemas[@]}"; do
  plan candidate "$schema" "/tmp/codexia-schema/$schema.sql" "$schema-noop"
  no_diff "$schema-noop"
done
# Additive update with a synthetic existing row, then check stale-plan refusal.
db candidate -c "INSERT INTO public.project (id,title) VALUES ('00000000-0000-4000-8000-000000000001','comparison')"
cp "$comparison/schema/public.sql" "$report/public-additive.sql"
printf '\nALTER TABLE project ADD COLUMN comparison_note text;\n' >> "$report/public-additive.sql"
docker cp "$report/public-additive.sql" "$container:/tmp/public-additive.sql"
plan candidate public /tmp/public-additive.sql additive
apply candidate public additive
[[ $(db candidate -Atc "SELECT title FROM public.project WHERE id='00000000-0000-4000-8000-000000000001'") == comparison ]]
plan candidate public /tmp/public-additive.sql additive-noop
no_diff additive-noop
# Generate a drop plan only, never execute a destructive operation.
plan candidate public /tmp/codexia-schema/public.sql destructive-preview
node -e 'const p=require(process.argv[1]); if(!(p.groups??[]).flatMap(g=>g.steps??[]).some(s=>/DROP COLUMN.*comparison_note/i.test(s.sql??""))) throw Error("expected destructive preview");' "$report/destructive-preview.json"
printf '\nALTER TABLE project ADD COLUMN comparison_second text;\n' >> "$report/public-additive.sql"
docker cp "$report/public-additive.sql" "$container:/tmp/public-additive.sql"
plan candidate public /tmp/public-additive.sql stale
db candidate -c 'ALTER TABLE public.project ADD COLUMN comparison_drift text'
if apply candidate public stale; then echo 'Stale plan unexpectedly applied' >&2; exit 1; fi
grep -i 'schema fingerprint mismatch' "$report/stale.apply.log"
[[ $(db candidate -Atc "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='project' AND column_name='comparison_second'") == 0 ]]
printf 'Baseline DDL ms: %s\nCandidate plan/apply ms: %s\n' "$(cat "$report/baseline-ms.txt")" "$(cat "$report/candidate-ms.txt")"
echo "Comparison passed; evidence: $report"
