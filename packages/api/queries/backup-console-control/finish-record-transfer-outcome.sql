UPDATE codexia_backup.runs SET state = $2, phase = $3, reason_code = $4, observed_at = clock_timestamp() WHERE id = $1 AND state IN ('RUNNING', 'UNKNOWN')
