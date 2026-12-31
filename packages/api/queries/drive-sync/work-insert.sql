INSERT INTO codexia_drive_sync.work (project_id, folder_id, folder_name)
SELECT $1, $2, $3 FROM codexia_drive_sync.connection WHERE id = 'owner' AND connected_at::text = $4 AND status = 'active'
ON CONFLICT (project_id) DO NOTHING
