SELECT id, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at,
       (count(*) FILTER (WHERE NOT read) OVER ())::int AS unread
FROM codexia_job_history.inbox
WHERE ($1::text[] IS NULL OR project_key = ANY($1::text[])) AND NOT read
ORDER BY created_at DESC, id COLLATE "C" DESC
