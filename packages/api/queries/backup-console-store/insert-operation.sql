INSERT INTO codexia_backup.operations (id, request_id, kind, revision, probe_id)
VALUES ($1, $2, $3, $4, $5) RETURNING *
