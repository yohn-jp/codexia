\if :api_missing
CREATE ROLE codexia_backup_api_login LOGIN PASSWORD :'api_password' IN ROLE codexia_backup_api;
\endif
\if :executor_missing
CREATE ROLE codexia_backup_executor_login LOGIN PASSWORD :'executor_password' IN ROLE codexia_backup_executor;
\endif
DO $grants$
BEGIN
  IF EXISTS (
    SELECT FROM pg_auth_members m JOIN pg_roles gr ON gr.oid=m.roleid JOIN pg_roles login ON login.oid=m.member
    WHERE (gr.rolname IN ('codexia_backup_api','codexia_backup_executor','codexia_backup_api_login','codexia_backup_executor_login')
           OR login.rolname IN ('codexia_backup_api','codexia_backup_executor','codexia_backup_api_login','codexia_backup_executor_login'))
      AND (login.rolname <> (gr.rolname || '_login') OR m.admin_option OR NOT m.inherit_option)
  ) THEN RAISE EXCEPTION 'Backup role membership differs from the dedicated logins'; END IF;
END $grants$;
\set backup_api_login codexia_backup_api_login
\set backup_executor_login codexia_backup_executor_login
-- The shared verify-console-roles.sql follows on the same transactional connection.
