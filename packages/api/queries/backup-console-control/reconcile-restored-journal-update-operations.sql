UPDATE codexia_backup.operations SET state = 'BLOCKED', reason_code = 'restored_request_not_replayed',
             evidence = COALESCE(evidence, '{}'::jsonb) || $1::jsonb, observed_at = clock_timestamp() WHERE state IN ('QUEUED', 'RUNNING')
