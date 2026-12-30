UPDATE codexia_backup.runs SET state = 'RUNNING', phase = 'starting', reason_code = NULL, observed_at = clock_timestamp() WHERE id = $1
