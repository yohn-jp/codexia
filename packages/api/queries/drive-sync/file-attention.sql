UPDATE codexia_drive_sync.file SET attention = CASE WHEN attention = 'unexplained' THEN attention ELSE $3 END, last_error = $4, retry_at = $5, attempts = attempts + 1
WHERE project_id = $1 AND document_id = $2
