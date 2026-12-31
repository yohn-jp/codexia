INSERT INTO codexia_drive_sync.work (project_id, folder_id, folder_name)
VALUES ($1, $2, $3) ON CONFLICT (project_id) DO NOTHING
