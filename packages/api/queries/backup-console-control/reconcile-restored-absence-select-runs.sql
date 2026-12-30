SELECT 1 FROM codexia_backup.runs WHERE id = $1 AND state = 'FAILED' AND reason_code = 'restored_no_verified_transfer'
           AND evidence ->> 'executorFenceSha256' = $2 AND evidence ->> 'dispositionSha256' = $3
