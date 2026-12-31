UPDATE codexia_drive_sync.file f SET name = $3, remote_name = NULL, synced_title = d.title
FROM public.document d
WHERE f.project_id = $1 AND f.document_id = $2 AND d.project_id = f.project_id AND d.id = f.document_id
