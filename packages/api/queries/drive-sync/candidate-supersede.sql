UPDATE codexia_drive_sync.candidate SET status = 'superseded', resolved_at = clock_timestamp()
WHERE project_id = $1 AND document_id = $2 AND status = 'pending'
