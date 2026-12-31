UPDATE codexia_drive_sync.file SET file_id = $3, name = $4,
  synced_title = (SELECT title FROM public.document WHERE project_id = $1 AND id = $2), base_revision_id = NULL, remote_version = NULL,
  remote_sha256 = NULL, remote_validator = NULL, upload = NULL, held_revision_id = NULL, detached = false, remote_name = NULL,
  attention = NULL, attempts = 0, retry_at = NULL, last_error = NULL, synced_at = NULL
WHERE project_id = $1 AND document_id = $2
