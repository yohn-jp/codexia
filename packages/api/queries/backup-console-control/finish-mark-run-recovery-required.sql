UPDATE codexia_backup.runs SET phase = 'recovery_required', observed_at = clock_timestamp() WHERE id = $1 AND state = 'UNKNOWN'
