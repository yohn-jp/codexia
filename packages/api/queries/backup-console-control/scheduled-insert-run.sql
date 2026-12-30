INSERT INTO codexia_backup.runs
           (id, request_id, kind, revision, maintenance_window_id, schedule_slot_key, state, phase, source_sha, image_digest)
         VALUES ($1, $2, 'scheduled', $3, $4, $5, 'RUNNING', 'quiescing', $6, $7)
