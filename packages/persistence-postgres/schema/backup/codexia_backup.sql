CREATE TABLE credentials (
  id uuid PRIMARY KEY,
  envelope jsonb NOT NULL
);

CREATE TABLE revisions (
  revision integer PRIMARY KEY CHECK (revision > 0),
  destination jsonb NOT NULL,
  credential_id uuid REFERENCES credentials,
  key_id text,
  CHECK ((credential_id IS NULL) = (key_id IS NULL))
);

CREATE TABLE state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  draft_revision integer REFERENCES revisions,
  active_revision integer REFERENCES revisions,
  applied_at timestamptz,
  -- Unused. Kept because dropping it is a destructive change that requires separate approval.
  executor_seen_at timestamptz,
  executor_key_ids text[] NOT NULL DEFAULT '{}',
  executor_operator_origin text,
  run_executor_enabled boolean NOT NULL DEFAULT false,
  active_usable boolean NOT NULL DEFAULT false,
  active_health text NOT NULL DEFAULT 'unknown' CHECK (active_health IN ('unknown', 'ready', 'degraded'))
);

CREATE TABLE operations (
  id uuid PRIMARY KEY,
  request_id text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('probe', 'activate', 'disable')),
  revision integer NOT NULL REFERENCES revisions,
  probe_id uuid REFERENCES operations,
  state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED', 'RUNNING', 'PASSED', 'FAILED', 'BLOCKED', 'APPLIED')),
  reason_code text,
  evidence jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'activate') = (probe_id IS NOT NULL))
);

-- Owner-requested host backups are distinct from configuration probes and apply operations.
CREATE TABLE runs (
  id uuid PRIMARY KEY,
  request_id text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('manual', 'scheduled', 'deploy')),
  revision integer REFERENCES revisions,
  maintenance_window_id text,
  schedule_slot_key text UNIQUE,
  state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED', 'RUNNING', 'UNKNOWN', 'FAILED', 'BLOCKED', 'REMOTE_VERIFIED')),
  phase text NOT NULL DEFAULT 'queued',
  reason_code text,
  source_sha text CHECK (source_sha IS NULL OR source_sha ~ '^[0-9a-f]{40}$'),
  image_digest text CHECK (image_digest IS NULL OR image_digest ~ '^sha256:[0-9a-f]{64}$'),
  candidate_source_sha text CHECK (candidate_source_sha IS NULL OR candidate_source_sha ~ '^[0-9a-f]{40}$'),
  candidate_image_digest text CHECK (candidate_image_digest IS NULL OR candidate_image_digest ~ '^sha256:[0-9a-f]{64}$'),
  manifest_sha256 text CHECK (manifest_sha256 IS NULL OR manifest_sha256 ~ '^[0-9a-f]{64}$'),
  evidence jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (image_digest IS NULL OR source_sha IS NOT NULL),
  CHECK ((kind IN ('manual', 'scheduled')) = (maintenance_window_id IS NOT NULL)),
  CHECK ((kind = 'scheduled') = (schedule_slot_key IS NOT NULL)),
  CHECK (kind <> 'deploy' OR (candidate_source_sha IS NOT NULL AND candidate_image_digest IS NOT NULL))
);
CREATE INDEX backup_runs_queue ON runs (created_at, id) WHERE state = 'QUEUED';
CREATE UNIQUE INDEX backup_runs_in_flight ON runs ((true)) WHERE state IN ('QUEUED', 'RUNNING');

CREATE TABLE restore_drills (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs,
  source_sha text NOT NULL CHECK (source_sha ~ '^[0-9a-f]{40}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  receipt_sha256 text NOT NULL CHECK (receipt_sha256 ~ '^[0-9a-f]{64}$'),
  api_ready boolean NOT NULL DEFAULT false,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id, receipt_sha256)
);

CREATE INDEX backup_operations_queue ON operations (created_at, id) WHERE state = 'QUEUED';
CREATE UNIQUE INDEX backup_operations_in_flight
  ON operations ((true)) WHERE state IN ('QUEUED', 'RUNNING');

REVOKE ALL ON TABLE credentials, revisions, state, operations, runs, restore_drills FROM PUBLIC;
GRANT INSERT (id, envelope) ON credentials TO codexia_backup_api;
GRANT SELECT ON credentials TO codexia_backup_executor;
GRANT SELECT ON revisions, state, operations
  TO codexia_backup_api, codexia_backup_executor;
GRANT SELECT ON runs TO codexia_backup_api, codexia_backup_executor;
GRANT SELECT ON restore_drills TO codexia_backup_api, codexia_backup_executor;
GRANT INSERT ON revisions TO codexia_backup_api;
GRANT UPDATE (draft_revision) ON state TO codexia_backup_api;
GRANT INSERT (id, request_id, kind, revision, probe_id) ON operations TO codexia_backup_api;
GRANT INSERT (id, request_id, kind, revision, maintenance_window_id) ON runs TO codexia_backup_api;
GRANT INSERT (id, run_id, source_sha, manifest_sha256, receipt_sha256, api_ready) ON restore_drills TO codexia_backup_executor;
GRANT INSERT (id, request_id, kind, revision, maintenance_window_id, schedule_slot_key, state, phase, reason_code, source_sha, image_digest, candidate_source_sha, candidate_image_digest)
  ON runs TO codexia_backup_executor;
GRANT UPDATE (active_revision, applied_at, executor_seen_at, executor_key_ids, executor_operator_origin, active_health, active_usable, run_executor_enabled)
  ON state TO codexia_backup_executor;
GRANT UPDATE (state, reason_code, evidence, observed_at) ON operations TO codexia_backup_executor;
GRANT UPDATE (state, phase, reason_code, source_sha, image_digest, candidate_source_sha, candidate_image_digest, manifest_sha256, evidence, observed_at)
  ON runs TO codexia_backup_executor;
