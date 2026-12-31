-- Recover only the empty database left by an interrupted first PostgreSQL initialization.
-- The caller proves the database is pristine and the reviewed initialization was approved before executing this file.
\set ON_ERROR_STOP on
\getenv app_password PG_APP_PASSWORD
\if :{?app_password}
\else
  \echo 'PG_APP_PASSWORD is required'
  SELECT 1/0;
\endif
BEGIN;
SELECT format('CREATE ROLE codexia LOGIN PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'codexia') \gexec
SELECT 'CREATE ROLE codexia_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'codexia_owner') \gexec
ALTER DATABASE codexia OWNER TO codexia_owner;
GRANT CONNECT ON DATABASE codexia TO codexia;
COMMIT;
