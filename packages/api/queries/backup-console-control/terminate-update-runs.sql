UPDATE codexia_backup.runs SET state = $3, phase = CASE WHEN $3 = 'UNKNOWN' THEN 'recovery_required' ELSE 'failed' END,
       reason_code = $4, observed_at = clock_timestamp() WHERE id = $1 AND (($2 = 'deploy' AND kind = 'deploy') OR ($2 <> 'deploy' AND kind IN ('manual', 'scheduled'))) AND state IN ('QUEUED', 'RUNNING', 'UNKNOWN') AND reason_code IS DISTINCT FROM $5
