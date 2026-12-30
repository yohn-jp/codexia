UPDATE codexia_backup.runs SET state = 'UNKNOWN', phase = 'recovery_required', reason_code = $1,
             evidence = COALESCE(evidence, '{}'::jsonb) || $2::jsonb || jsonb_build_object('restoredReasonCode', reason_code),
             observed_at = clock_timestamp() WHERE state IN ('RUNNING', 'UNKNOWN') AND reason_code IS DISTINCT FROM $1
