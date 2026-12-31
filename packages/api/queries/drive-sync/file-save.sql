-- Recorded only while the connection and the work it was published under are still in effect.
INSERT INTO codexia_drive_sync.file (project_id, document_id, file_id, revision_id, title, file_version, error, synced_at)
SELECT w.project_id, $4, $5, $6, $7, $8, $9, CASE WHEN $9::text IS NULL THEN clock_timestamp() END
FROM codexia_drive_sync.connection c, codexia_drive_sync.work w
WHERE c.id = 'owner' AND c.connected_at::text = $1 AND c.status = 'active' AND w.project_id = $2 AND NOT w.paused AND w.version = $3
FOR SHARE
ON CONFLICT (project_id, document_id) DO UPDATE SET file_id = excluded.file_id, revision_id = excluded.revision_id,
  title = excluded.title, file_version = excluded.file_version, error = excluded.error,
  synced_at = COALESCE(excluded.synced_at, codexia_drive_sync.file.synced_at)
