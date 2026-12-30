UPDATE codexia_job_history.job SET status='running',
  updated_at=GREATEST(date_trunc('milliseconds', statement_timestamp()), updated_at + interval '1 millisecond')
WHERE id=$1 AND kind='domain' AND status='queued'
RETURNING id, kind, owner_key, project_key, type, status, progress, error, error_code, retryable, created_at, updated_at, finished_at, NULL::jsonb AS result
