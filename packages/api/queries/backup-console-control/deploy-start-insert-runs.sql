INSERT INTO codexia_backup.runs (id, request_id, kind, revision, source_sha, image_digest, candidate_source_sha, candidate_image_digest, state, phase)
         VALUES ($1, $2, 'deploy', $3, $4, $5, $6, $7, 'RUNNING', 'admission')
