UPDATE codexia_drive_sync.connection SET status = $1, retry_at = $2, last_error = $3
WHERE id = 'owner' AND connected_at::text = $4
