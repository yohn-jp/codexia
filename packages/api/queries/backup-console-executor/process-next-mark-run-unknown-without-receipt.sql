UPDATE codexia_backup.runs SET state = 'UNKNOWN', phase = 'recovery_required', reason_code = 'receipt_missing', observed_at = clock_timestamp() WHERE id = $1 AND state = 'RUNNING'
