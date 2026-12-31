UPDATE codexia_drive_sync.work SET paused = COALESCE($3, paused), checked_at = NULL, version = version + 1
WHERE project_id = $1 AND version = $2
