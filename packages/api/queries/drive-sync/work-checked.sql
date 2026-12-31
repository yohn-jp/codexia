UPDATE codexia_drive_sync.work SET checked_at = clock_timestamp(),
  succeeded_at = CASE WHEN $4 THEN clock_timestamp() ELSE succeeded_at END
WHERE project_id = $1 AND NOT paused AND version = $3 AND EXISTS (SELECT FROM codexia_drive_sync.connection
  WHERE id = 'owner' AND connected_at::text = $2 AND status = 'active')
