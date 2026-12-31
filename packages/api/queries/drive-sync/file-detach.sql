UPDATE codexia_drive_sync.file SET detached = true, attention = NULL, upload = NULL, retry_at = NULL, last_error = NULL,
  remote_name = NULL
WHERE project_id = $1 AND document_id = $2
