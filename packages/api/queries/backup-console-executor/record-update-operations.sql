UPDATE codexia_backup.operations SET state = $2, reason_code = $3, evidence = $4, observed_at = clock_timestamp() WHERE id = $1
