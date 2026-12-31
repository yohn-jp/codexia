UPDATE codexia_drive_sync.incoming SET status = 'ignored' WHERE project_id = $1 AND file_id = $2 AND status = 'pending'
