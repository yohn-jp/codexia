CREATE TABLE project_operation_audit (
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE RESTRICT,
  id uuid NOT NULL,
  actor_id text NOT NULL CHECK (length(btrim(actor_id)) > 0),
  operation text NOT NULL CHECK (length(btrim(operation)) > 0),
  targets jsonb NOT NULL CHECK (jsonb_typeof(targets) = 'array' AND jsonb_array_length(targets) > 0),
  before_version integer CHECK (before_version > 0),
  after_version integer NOT NULL CHECK (after_version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, id),
  CHECK (before_version IS NULL OR after_version > before_version)
);

CREATE INDEX project_operation_audit_page_idx ON project_operation_audit(project_id, created_at DESC, id DESC);

ALTER TABLE edit_operation
  ADD COLUMN audit_actor_id text CHECK (length(btrim(audit_actor_id)) > 0),
  ADD COLUMN before_project_version integer CHECK (before_project_version > 0),
  ADD COLUMN after_project_version integer CHECK (after_project_version > before_project_version);
