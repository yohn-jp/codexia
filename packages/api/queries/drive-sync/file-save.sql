INSERT INTO codexia_drive_sync.file (project_id, document_id, file_id, revision_id, title, file_version, error, synced_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7::text IS NULL THEN clock_timestamp() END)
ON CONFLICT (project_id, document_id) DO UPDATE SET file_id = excluded.file_id, revision_id = excluded.revision_id,
  title = excluded.title, file_version = excluded.file_version, error = excluded.error,
  synced_at = COALESCE(excluded.synced_at, codexia_drive_sync.file.synced_at)
