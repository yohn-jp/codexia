UPDATE codexia_backup.runs SET state = 'REMOTE_VERIFIED', phase = 'complete', reason_code = NULL,
         manifest_sha256 = $2, evidence = $3, observed_at = clock_timestamp()
         WHERE id = $1 AND revision = $4 AND state IN ('RUNNING', 'UNKNOWN')
