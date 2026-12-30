UPDATE codexia_backup.runs SET state = 'FAILED', phase = 'failed', reason_code = 'restored_no_verified_transfer',
           evidence = evidence || jsonb_build_object('dispositionSha256', $3::text), observed_at = clock_timestamp()
         WHERE id = $1 AND state = 'UNKNOWN' AND reason_code = $2 AND evidence ->> 'executorFenceSha256' = $4
