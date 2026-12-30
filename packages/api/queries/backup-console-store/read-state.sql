SELECT *, COALESCE(executor_seen_at > clock_timestamp() - interval '90 seconds', false) AS executor_live
FROM codexia_backup.state
