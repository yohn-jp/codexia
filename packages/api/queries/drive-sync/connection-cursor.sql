UPDATE codexia_drive_sync.connection SET changes_cursor = $1 WHERE id = 'owner' AND connected_at::text = $2
