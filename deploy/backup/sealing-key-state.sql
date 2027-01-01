SELECT to_regclass('codexia_backup.credentials') IS NOT NULL AS has_credentials \gset
\if :has_credentials
SELECT NOT EXISTS(SELECT FROM codexia_backup.credentials)
  AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('codexia_backup_api_login', 'codexia_backup_executor_login'));
\else
SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('codexia_backup_api_login', 'codexia_backup_executor_login'));
\endif
