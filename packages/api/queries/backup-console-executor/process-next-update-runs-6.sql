UPDATE codexia_backup.runs SET observed_at = clock_timestamp(),
                   state = CASE WHEN phase = 'starting' THEN 'FAILED' ELSE 'UNKNOWN' END,
                   phase = CASE WHEN phase = 'starting' THEN 'failed' ELSE 'recovery_required' END,
                   reason_code = CASE WHEN phase = 'starting' THEN 'runner_not_started' ELSE 'runner_interrupted' END
                 WHERE id = $1 AND state = 'RUNNING'
