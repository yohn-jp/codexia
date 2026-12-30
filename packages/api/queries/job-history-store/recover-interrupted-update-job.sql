UPDATE codexia_job_history.job SET status='error', error='worker_interrupted', error_code='worker_interrupted', retryable=true,
             updated_at=$2, finished_at=$2, retained_bytes=$3 WHERE id=$1
