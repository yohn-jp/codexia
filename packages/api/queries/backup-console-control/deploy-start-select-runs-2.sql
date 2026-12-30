SELECT 1 FROM codexia_backup.runs WHERE state IN ('QUEUED', 'RUNNING') OR (state = 'UNKNOWN' AND reason_code = $1)
