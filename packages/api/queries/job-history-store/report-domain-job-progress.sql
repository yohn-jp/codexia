UPDATE codexia_job_history.job SET progress=$2,
  updated_at=GREATEST(date_trunc('milliseconds', statement_timestamp()), updated_at + interval '1 millisecond')
WHERE id=$1 AND kind='domain' AND status='running' AND progress IS DISTINCT FROM $2
RETURNING id, kind, owner_key, project_key, type, status, progress, error, error_code, retryable, created_at, updated_at, finished_at, NULL::jsonb AS result
