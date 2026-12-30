SELECT id, kind, owner_key, project_key, type, status, progress, error, error_code, retryable, created_at, updated_at, finished_at, result
FROM codexia_job_history.job
WHERE ($1::text[] IS NULL OR project_key = ANY($1::text[]))
ORDER BY created_at DESC, id COLLATE "C" DESC
