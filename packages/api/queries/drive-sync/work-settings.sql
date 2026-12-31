UPDATE codexia_drive_sync.work SET auto_apply = COALESCE($3, auto_apply), paused = COALESCE($4, paused), version = version + 1
WHERE project_id = $1 AND version = $2
