CREATE SCHEMA codexia_speaker_state;

-- Applied rule gate per project version and engine identity. An empty gate and an absent row are different states.
CREATE TABLE codexia_speaker_state.rule_gate (
  project_id text NOT NULL CHECK (length(project_id) BETWEEN 1 AND 256),
  project_version bigint NOT NULL CHECK (project_version >= 0),
  engine_identity char(64) NOT NULL CHECK (engine_identity ~ '^[a-f0-9]{64}$'),
  identity jsonb NOT NULL CHECK (jsonb_typeof(identity) = 'object'),
  gate jsonb NOT NULL CHECK (jsonb_typeof(gate) = 'object' AND octet_length(gate::text) <= 4194304),
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, project_version, engine_identity)
);

-- Display evaluation result. Writing one never touches the applied gate.
CREATE TABLE codexia_speaker_state.evaluation (
  project_id text NOT NULL CHECK (length(project_id) BETWEEN 1 AND 256),
  project_version bigint NOT NULL CHECK (project_version >= 0),
  engine_identity char(64) NOT NULL CHECK (engine_identity ~ '^[a-f0-9]{64}$'),
  identity jsonb NOT NULL CHECK (jsonb_typeof(identity) = 'object'),
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object' AND octet_length(report::text) <= 16777216),
  evaluated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, project_version, engine_identity)
);
