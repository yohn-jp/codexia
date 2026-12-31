UPDATE codexia_drive_sync.work SET checked_at = clock_timestamp(),
  succeeded_at = CASE WHEN $2 THEN clock_timestamp() ELSE succeeded_at END
WHERE project_id = $1
