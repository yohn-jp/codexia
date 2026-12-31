UPDATE codexia_drive_sync.work SET folder_id = $3, folder_name = $4
WHERE project_id = $1 AND NOT paused AND EXISTS (SELECT FROM codexia_drive_sync.connection
  WHERE id = 'owner' AND connected_at::text = $2 AND status = 'active')
