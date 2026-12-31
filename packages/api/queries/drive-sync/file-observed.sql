UPDATE codexia_drive_sync.file SET remote_version = $3, remote_sha256 = $4, remote_validator = $5,
  attention = CASE WHEN attention IN ('unexplained', 'send_unknown') THEN attention ELSE NULL END, attempts = 0, retry_at = NULL, last_error = NULL
WHERE project_id = $1 AND document_id = $2
