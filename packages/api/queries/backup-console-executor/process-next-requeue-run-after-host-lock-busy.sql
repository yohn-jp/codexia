UPDATE codexia_backup.runs SET state = 'QUEUED', phase = 'queued', reason_code = 'host_lock_busy', observed_at = clock_timestamp() WHERE id = $1 AND state = 'RUNNING'
