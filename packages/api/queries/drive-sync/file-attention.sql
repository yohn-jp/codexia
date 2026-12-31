UPDATE codexia_drive_sync.file SET attention = $3, last_error = $4, retry_at = $5, attempts = attempts + 1
WHERE project_id = $1 AND document_id = $2
