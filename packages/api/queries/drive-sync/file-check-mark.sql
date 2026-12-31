UPDATE codexia_drive_sync.file SET check_pending = true WHERE file_id = ANY($1)
