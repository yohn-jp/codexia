INSERT INTO codexia_drive_sync.file (project_id, document_id, file_id, name, synced_title)
SELECT $1, $2, $3, $4, d.title FROM public.document d WHERE d.project_id = $1 AND d.id = $2
ON CONFLICT (project_id, document_id) DO NOTHING
