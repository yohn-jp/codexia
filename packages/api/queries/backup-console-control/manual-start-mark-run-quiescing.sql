UPDATE codexia_backup.runs SET state = 'RUNNING', phase = 'quiescing', source_sha = $2, image_digest = $3, reason_code = NULL, observed_at = clock_timestamp() WHERE id = $1
