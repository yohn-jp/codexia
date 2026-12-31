-- One-way publication of manuscripts to native Google Docs (#2521). Manuscript bodies stay in
-- public.document_revision; this schema only records where they were published, so that confirming a save never waits
-- for or writes to it.

-- One Google account per deployment. The credential is sealed by the API before it is stored.
CREATE TABLE connection (
  id text PRIMARY KEY CHECK (id = 'owner'),
  credential jsonb NOT NULL CHECK (jsonb_typeof(credential) = 'object'),
  status text NOT NULL CHECK (status IN ('active', 'reauth_required')),
  retry_at timestamptz,
  last_error text,
  connected_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE work (
  project_id uuid PRIMARY KEY,
  folder_id text NOT NULL,
  folder_name text NOT NULL,
  paused boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- NULL asks for a comparison of every document now.
  checked_at timestamptz,
  succeeded_at timestamptz
);

-- What the last attempt on a document published. The Google document itself is found in the work folder.
CREATE TABLE file (
  project_id uuid NOT NULL REFERENCES work(project_id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  file_id text,
  revision_id uuid NOT NULL,
  title text NOT NULL,
  -- Drive file version at which the text was seen to match; NULL until a later comparison confirms a write.
  file_version text,
  error text,
  synced_at timestamptz,
  PRIMARY KEY (project_id, document_id)
);
