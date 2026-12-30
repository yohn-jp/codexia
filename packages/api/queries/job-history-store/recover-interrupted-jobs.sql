SELECT id, kind, owner_key, project_key, type, status, progress, error, error_code, retryable, created_at, updated_at, finished_at,
       NULL::jsonb AS result
FROM codexia_job_history.job WHERE finished_at IS NULL
