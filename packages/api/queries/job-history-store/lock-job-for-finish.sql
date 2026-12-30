SELECT id, kind, owner_key, project_key, type, status, progress, error, error_code, retryable, created_at, updated_at, finished_at,
       CASE WHEN finished_at IS NOT NULL THEN result END AS result
FROM codexia_job_history.job WHERE id=$1 FOR UPDATE
