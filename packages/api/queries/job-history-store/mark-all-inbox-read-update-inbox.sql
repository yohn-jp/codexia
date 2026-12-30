UPDATE codexia_job_history.inbox SET read=true WHERE NOT read AND ($1::text[] IS NULL OR project_key = ANY($1::text[]))
