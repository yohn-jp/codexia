UPDATE codexia_drive_sync.candidate SET status = $2, applied_revision_id = $3, resolved_by = $4, resolved_at = clock_timestamp()
WHERE id = $1 AND status = 'pending'
