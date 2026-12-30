SELECT * FROM codexia_backup.runs WHERE kind = 'manual' AND state = 'QUEUED' ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
