INSERT INTO codexia_backup.runs (id, request_id, kind, revision, maintenance_window_id)
         VALUES ($1, $2, 'manual', $3, $4) RETURNING *
