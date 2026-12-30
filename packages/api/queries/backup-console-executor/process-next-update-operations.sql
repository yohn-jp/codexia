UPDATE codexia_backup.operations SET state = 'BLOCKED', reason_code = 'executor_interrupted',
           observed_at = clock_timestamp() WHERE state = 'RUNNING'
