UPDATE codexia_drive_sync.connection SET polled_at = $1, succeeded_at = $1, retry_at = NULL, last_error = NULL WHERE id = 'owner' AND connected_at::text = $2
