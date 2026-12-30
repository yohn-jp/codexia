UPDATE codexia_backup.runs SET state = 'FAILED', phase = 'failed', reason_code = 'manifest_digest_mismatch', observed_at = clock_timestamp() WHERE id = $1 AND state IN ('RUNNING', 'UNKNOWN')
