UPDATE codexia_drive_sync.file SET attention = NULL, attempts = 0, retry_at = NULL, last_error = NULL
WHERE project_id = $1 AND document_id = $2
