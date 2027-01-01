SELECT run_executor_enabled AND :'key_id' = ANY(executor_key_ids)
  AND executor_seen_at >= :'start_time'::timestamptz
  AND executor_seen_at > clock_timestamp() - interval '10 seconds' FROM codexia_backup.state;
