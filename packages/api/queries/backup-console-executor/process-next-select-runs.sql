SELECT 1 FROM codexia_backup.runs WHERE state = 'UNKNOWN' AND reason_code = $1 LIMIT 1
