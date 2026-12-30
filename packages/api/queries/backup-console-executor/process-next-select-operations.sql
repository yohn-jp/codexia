SELECT * FROM codexia_backup.operations WHERE state = 'QUEUED' ORDER BY created_at, id LIMIT 1
