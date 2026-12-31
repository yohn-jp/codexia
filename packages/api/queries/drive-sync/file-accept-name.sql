UPDATE codexia_drive_sync.file SET name = remote_name, remote_name = NULL,
  synced_title = (SELECT title FROM public.document WHERE project_id = $1 AND id = $2)
WHERE project_id = $1 AND document_id = $2 AND remote_name IS NOT NULL
