UPDATE codexia_drive_sync.connection SET requested_at = clock_timestamp(), retry_at = NULL WHERE id = 'owner'
