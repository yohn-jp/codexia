INSERT INTO codexia_job_history.job
       (id, kind, owner_key, project_key, type, status, progress, result, error, error_code, retryable, created_at, updated_at, finished_at, retained_bytes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15)
