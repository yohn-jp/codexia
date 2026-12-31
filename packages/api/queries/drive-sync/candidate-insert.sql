INSERT INTO codexia_drive_sync.candidate
  (id, project_id, document_id, kind, status, base_revision_id, local_revision_id, markdown, sha256, remote_version, approval_required)
VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9, $10)
