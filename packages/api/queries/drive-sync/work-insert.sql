INSERT INTO codexia_drive_sync.work (project_id, folder_id, folder_name, auto_apply)
VALUES ($1, $2, $3, $4) ON CONFLICT (project_id) DO NOTHING
