-- Codexia business authorization of additional users (issue #2383). Identity and authentication stay in codexia_auth.
-- A user without a row, or without a project_member row, holds no permission.
CREATE TABLE member (
  user_id text PRIMARY KEY CHECK (length(btrim(user_id)) > 0 AND user_id <> 'owner'),
  active boolean NOT NULL DEFAULT true,
  create_projects boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE project_member (
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE RESTRICT,
  user_id text NOT NULL REFERENCES member(user_id) ON DELETE CASCADE,
  permissions text[] NOT NULL CHECK (
    'read' = ANY (permissions) AND permissions <@ ARRAY['read', 'write', 'propose', 'approve', 'publish', 'manage']
  ),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX project_member_user_idx ON project_member(user_id);
