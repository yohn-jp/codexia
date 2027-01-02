-- Read-only observation: a missing schema is admissible only without orphaned login roles.
SELECT to_regnamespace('codexia_backup') IS NOT NULL AS has_schema \gset
\if :has_schema
SELECT executor_key_ids = '{}' AND NOT run_executor_enabled AND active_revision IS NULL FROM codexia_backup.state WHERE singleton;
\else
SELECT CASE WHEN EXISTS (SELECT FROM pg_roles WHERE rolname IN ('codexia_backup_api_login','codexia_backup_executor_login'))
  THEN 'orphaned' ELSE 'absent' END;
\endif
