UPDATE codexia_drive_sync.file SET base_revision_id = $3, remote_version = $4, remote_sha256 = $5, remote_validator = $6,
  upload = NULL, attention = NULL, attempts = 0, retry_at = NULL, last_error = NULL, synced_at = clock_timestamp(),
  held_revision_id = NULL
WHERE project_id = $1 AND document_id = $2
