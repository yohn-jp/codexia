UPDATE codexia_backup.state
           SET executor_seen_at = clock_timestamp(), executor_key_ids = $1, active_usable = $2, executor_operator_origin = $3, run_executor_enabled = $4
