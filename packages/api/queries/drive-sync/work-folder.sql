UPDATE codexia_drive_sync.work SET folder_id = $4, folder_name = $5
WHERE project_id = $1 AND NOT paused AND version = $3 AND EXISTS (SELECT FROM codexia_drive_sync.connection
  WHERE id = 'owner' AND connected_at::text = $2 AND status = 'active')
