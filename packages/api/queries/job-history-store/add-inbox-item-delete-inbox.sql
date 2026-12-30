DELETE FROM codexia_job_history.inbox WHERE NOT read AND job_type=$1 AND project_key=$2
