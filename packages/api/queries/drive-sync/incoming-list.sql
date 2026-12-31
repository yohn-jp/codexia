SELECT file_id AS "fileId", name, detected_at AS "detectedAt"
FROM codexia_drive_sync.incoming WHERE project_id = $1 AND status = 'pending' ORDER BY detected_at, file_id
