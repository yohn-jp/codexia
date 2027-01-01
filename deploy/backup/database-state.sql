-- Admit only an absent namespace without orphaned logins, or an administrator-owned journal.
SELECT CASE WHEN to_regnamespace('codexia_backup') IS NULL THEN
  CASE WHEN EXISTS (SELECT FROM pg_roles WHERE rolname IN
    ('codexia_backup_api_login','codexia_backup_executor_login'))
    THEN 'unknown' ELSE 'absent' END
  WHEN NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='codexia_backup' AND nspowner=current_user::regrole)
    OR EXISTS (SELECT FROM pg_class WHERE relnamespace=to_regnamespace('codexia_backup') AND relowner<>current_user::regrole)
    THEN 'unknown'
  ELSE 'journal' END;
SELECT rolname FROM pg_roles WHERE rolname IN ('codexia_backup_api_login','codexia_backup_executor_login');
