#!/bin/sh
set -eu

# The canonical pg_hba.conf requires SCRAM even for Unix-domain connections
# during entrypoint initialization. Read the existing mounted credential,
# never place it in command arguments or persistent files.
PGPASSWORD=$(cat /run/secrets/admin-password)
export PGPASSWORD
PG_APP_PASSWORD=$(cat /run/secrets/app-password)
export PG_APP_PASSWORD
case "$PG_APP_PASSWORD" in *[!A-Fa-f0-9]*|'') echo "PostgreSQL application password must be hexadecimal" >&2; exit 1 ;; esac

psql --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password PG_APP_PASSWORD
BEGIN;
SELECT format('CREATE ROLE codexia LOGIN PASSWORD %L', :'app_password') \gexec
-- The runtime login never owns the database or its objects. The NOLOGIN owner is only
-- assumed by the protected administrator during initialization and migration.
CREATE ROLE codexia_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER DATABASE codexia OWNER TO codexia_owner;
GRANT CONNECT ON DATABASE codexia TO codexia;
COMMIT;
SQL

unset PG_APP_PASSWORD PGPASSWORD
