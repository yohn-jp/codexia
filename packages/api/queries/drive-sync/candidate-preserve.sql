-- The pre-update bytes of a Drive file that no Revision or candidate holds exactly. Never shown as pending.
INSERT INTO codexia_drive_sync.candidate
  (id, project_id, document_id, kind, status, base_revision_id, local_revision_id, markdown, sha256, remote_version, resolved_at)
VALUES ($1, $2, $3, 'change', 'superseded', $4, $5, $6, $7, $8, clock_timestamp())
