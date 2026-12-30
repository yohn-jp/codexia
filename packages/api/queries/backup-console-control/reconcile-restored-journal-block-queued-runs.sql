UPDATE codexia_backup.runs SET state = 'BLOCKED', phase = 'blocked',
             reason_code = 'restored_request_not_replayed', evidence = COALESCE(evidence, '{}'::jsonb) || $1::jsonb,
             observed_at = clock_timestamp() WHERE state = 'QUEUED'
