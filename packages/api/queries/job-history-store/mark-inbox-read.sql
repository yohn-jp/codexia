UPDATE codexia_job_history.inbox SET read=true
WHERE id=$1 AND ($2::text[] IS NULL OR project_key = ANY($2::text[]))
RETURNING id, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at
