-- Google Drive Markdown sync (#2508). Only state the Core does not already own. Manuscript bodies stay in
-- public.document_revision; pending uploads are derived from the difference between a document head and
-- base_revision_id, so confirming a save never waits for or writes to this schema.

-- One Google account per deployment. The credential is sealed by the API before it is stored.
CREATE TABLE connection (
  id text PRIMARY KEY CHECK (id = 'owner'),
  credential jsonb NOT NULL CHECK (jsonb_typeof(credential) = 'object'),
  status text NOT NULL CHECK (status IN ('active', 'reauth_required')),
  -- Whether Drive was observed to reject an update carrying a stale validator. Only 'enforced' permits overwrite.
  conditional_update text NOT NULL CHECK (conditional_update IN ('unknown', 'enforced', 'unenforced')),
  changes_cursor text,
  channel jsonb CHECK (channel IS NULL OR jsonb_typeof(channel) = 'object'),
  requested_at timestamptz,
  polled_at timestamptz,
  succeeded_at timestamptz,
  retry_at timestamptz,
  last_error text,
  connected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE TABLE work (
  project_id uuid PRIMARY KEY,
  folder_id text NOT NULL UNIQUE,
  folder_name text NOT NULL,
  auto_apply boolean NOT NULL DEFAULT false,
  paused boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  succeeded_at timestamptz
);

CREATE TABLE file (
  project_id uuid NOT NULL REFERENCES work(project_id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  file_id text NOT NULL UNIQUE,
  name text NOT NULL,
  synced_title text NOT NULL,
  -- Last Revision known to be identical on both sides; NULL until the first upload is confirmed.
  base_revision_id uuid,
  remote_version text,
  remote_sha256 char(64),
  remote_validator text,
  -- Update recorded before it is sent: {operationId, revisionId, sha256, expectedVersion, startedAt}. Never resent
  -- while its outcome is unknown. It ends on Drive's answer or when the file carries operationId; content alone does
  -- not show that the request is over.
  upload jsonb CHECK (upload IS NULL OR jsonb_typeof(upload) = 'object'),
  -- Condition that needs more than the Revision comparison: missing remote file, moved file, or a failed request.
  -- 'send_unknown': a sent update is not visible and may still arrive. 'unexplained': the file changed in a way the
  -- update does not explain. Both stop further writes of this document until the Owner decides.
  attention text CHECK (attention IN
    ('remote_deleted', 'remote_moved', 'unsupported', 'permission_lost', 'failed', 'send_unknown', 'unexplained')),
  -- The Owner rejected external content: nothing is sent over it until the Owner orders that separately.
  held_revision_id uuid,
  -- The Owner stopped syncing this document. The row stays so that it is not uploaded again.
  detached boolean NOT NULL DEFAULT false,
  -- The change feed reported this file and it has not been compared yet. Set in the transaction that advances the cursor.
  check_pending boolean NOT NULL DEFAULT false,
  -- A name given in Drive that the Owner has not yet accepted.
  remote_name text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  retry_at timestamptz,
  last_error text,
  synced_at timestamptz,
  PRIMARY KEY (project_id, document_id)
);

-- External content that was taken from Drive. Rows outlive the link: unlinking a work never drops fetched text.
CREATE TABLE candidate (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  document_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('change', 'conflict')),
  status text NOT NULL CHECK (status IN ('pending', 'applied', 'rejected', 'superseded')),
  base_revision_id uuid,
  local_revision_id uuid NOT NULL,
  markdown text NOT NULL,
  sha256 char(64) NOT NULL,
  remote_version text NOT NULL,
  change_set_id uuid,
  approval_required boolean NOT NULL DEFAULT false,
  applied_revision_id uuid,
  detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  resolved_by text
);

CREATE UNIQUE INDEX candidate_one_pending_idx ON candidate (project_id, document_id) WHERE status = 'pending';

-- Markdown files that appeared in a work folder without belonging to a document. Imported only on confirmation.
CREATE TABLE incoming (
  project_id uuid NOT NULL REFERENCES work(project_id) ON DELETE CASCADE,
  file_id text NOT NULL,
  name text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'ignored')),
  detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, file_id)
);

CREATE TABLE event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES work(project_id) ON DELETE CASCADE,
  document_id uuid,
  source text NOT NULL CHECK (source IN ('codexia', 'drive')),
  result text NOT NULL,
  revision_id uuid,
  actor_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX event_project_idx ON event (project_id, id DESC);
