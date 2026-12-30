UPDATE codexia_backup.runs SET state = 'REMOTE_VERIFIED', phase = 'complete', reason_code = NULL,
             manifest_sha256 = $2, evidence = COALESCE(evidence, '{}'::jsonb) || $3::jsonb, observed_at = clock_timestamp() WHERE id = $1
