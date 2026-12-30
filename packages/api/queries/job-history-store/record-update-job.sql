UPDATE codexia_job_history.job SET status=$2, progress=$3, result=$4::jsonb, error=$5, error_code=$6, retryable=$7,
             updated_at=$8, finished_at=$9, retained_bytes=$10 WHERE id=$1
