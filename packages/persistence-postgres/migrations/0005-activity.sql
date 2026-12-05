CREATE SCHEMA codexia_activity;

-- One current cursor per owner, project and device type.
CREATE TABLE codexia_activity.cursor (
  owner_key char(64) NOT NULL CHECK (owner_key ~ '^[a-f0-9]{64}$'),
  project_id text NOT NULL CHECK (length(project_id) BETWEEN 1 AND 256 AND project_id ~ '^[A-Za-z0-9._:-]+$'),
  device_type text NOT NULL CHECK (device_type IN ('desktop', 'mobile')),
  scene_id text NOT NULL CHECK (length(scene_id) BETWEEN 1 AND 512 AND scene_id !~ '[[:cntrl:]]'),
  sentence_offset bigint CHECK (sentence_offset IS NULL OR abs(sentence_offset) <= 9007199254740991),
  page_index bigint CHECK (page_index IS NULL OR (page_index >= 0 AND page_index <= 9007199254740991)),
  updated_at timestamptz NOT NULL,
  current_writer char(64) CHECK (current_writer IS NULL OR current_writer ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (owner_key, project_id, device_type)
);

-- Per-writer sequence fences. page_sequence <= sequence; JavaScript safe-integer range.
CREATE TABLE codexia_activity.writer (
  owner_key char(64) NOT NULL,
  project_id text NOT NULL,
  device_type text NOT NULL,
  writer_key char(64) NOT NULL CHECK (writer_key ~ '^[a-f0-9]{64}$'),
  sequence bigint NOT NULL CHECK (sequence >= 1 AND sequence <= 9007199254740991),
  page_sequence bigint NOT NULL CHECK (page_sequence >= 0 AND page_sequence <= sequence),
  PRIMARY KEY (owner_key, project_id, device_type, writer_key),
  FOREIGN KEY (owner_key, project_id, device_type)
    REFERENCES codexia_activity.cursor (owner_key, project_id, device_type) ON DELETE CASCADE
);

-- The current writer must have a fence row for the same cursor (checked at commit).
ALTER TABLE codexia_activity.cursor
  ADD CONSTRAINT cursor_current_writer_fk FOREIGN KEY (owner_key, project_id, device_type, current_writer)
    REFERENCES codexia_activity.writer (owner_key, project_id, device_type, writer_key)
    DEFERRABLE INITIALLY DEFERRED;
