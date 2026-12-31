UPDATE codexia_drive_sync.work SET succeeded_at = clock_timestamp() WHERE project_id = $1
