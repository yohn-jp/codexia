-- Publish what this host can execute. An unchanged capability writes nothing.
UPDATE codexia_backup.state
           SET executor_key_ids = $1, active_usable = $2, executor_operator_origin = $3, run_executor_enabled = $4
           WHERE (executor_key_ids, active_usable, executor_operator_origin, run_executor_enabled)
             IS DISTINCT FROM ($1::text[], $2::boolean, $3::text, $4::boolean)
