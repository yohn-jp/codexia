INSERT INTO codexia_drive_sync.file (project_id, document_id, file_id, name)
VALUES ($1, $2, $3, $4) ON CONFLICT (project_id, document_id) DO NOTHING
