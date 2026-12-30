INSERT INTO codexia_job_history.inbox
       (id, position, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at)
     VALUES ($1,0,'job-complete',$2,$3,$4,$5,$6,false,'owner',$7,$8)
     ON CONFLICT (id) DO UPDATE SET job_id=EXCLUDED.job_id, job_type=EXCLUDED.job_type, title=EXCLUDED.title, body=EXCLUDED.body,
       status=EXCLUDED.status, read=EXCLUDED.read, user_id=EXCLUDED.user_id, project_key=EXCLUDED.project_key, created_at=EXCLUDED.created_at
