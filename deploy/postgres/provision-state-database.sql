-- Idempotent State database, Role and Schema for the OpenTofu `pg` backend.
-- Run by the PostgreSQL administrator over the host Unix socket. The State role password comes from the
-- caller's environment variable PG_STATE_PASSWORD (never argv). Existing roles are never re-passworded;
-- the caller verifies the login with the protected credential file instead.
\set ON_ERROR_STOP on
\getenv state_password PG_STATE_PASSWORD
\if :{?state_password}
\else
  \echo 'PG_STATE_PASSWORD is required'
  SELECT 1/0;
\endif

-- Report semantic catalog changes without including credentials or relying on DDL command tags.
SELECT jsonb_build_object(
  'role_exists', EXISTS (SELECT FROM pg_roles WHERE rolname = 'codexia_state'),
  'databases', (SELECT jsonb_agg(jsonb_build_object(
    'name', datname, 'owner', datdba,
    'acl', ARRAY(SELECT a::text FROM unnest(datacl) a ORDER BY a::text)
  ) ORDER BY datname) FROM pg_database WHERE datname IN ('codexia', 'tofu_state'))
)::text AS global_before \gset

SELECT format('CREATE ROLE codexia_state LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', :'state_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'codexia_state') \gexec

-- A pre-existing role of that name must be the dedicated unprivileged login and own no application membership.
DO $$
DECLARE state_role pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO STRICT state_role FROM pg_roles WHERE rolname = 'codexia_state';
  IF NOT state_role.rolcanlogin OR state_role.rolsuper OR state_role.rolcreatedb OR state_role.rolcreaterole
     OR state_role.rolreplication OR state_role.rolbypassrls
     OR EXISTS (SELECT FROM pg_auth_members WHERE roleid = state_role.oid OR member = state_role.oid) THEN
    RAISE EXCEPTION 'codexia_state must remain an unprivileged login without role memberships';
  END IF;
END
$$;

SELECT 'CREATE DATABASE tofu_state OWNER codexia_state'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'tofu_state') \gexec

-- Mutual isolation rests on CONNECT: PUBLIC holds it by default and pg_hba admits every role to every database.
-- The product database is closed to PUBLIC and reopened only for the roles that already depend on it.
REVOKE CONNECT ON DATABASE codexia FROM PUBLIC;
REVOKE CONNECT ON DATABASE codexia FROM codexia_state;
GRANT CONNECT ON DATABASE codexia TO codexia;
SELECT format('GRANT CONNECT ON DATABASE codexia TO %I', rolname) FROM pg_roles
WHERE rolname IN ('codexia_auth_runtime', 'codexia_backup_api', 'codexia_backup_executor') \gexec

REVOKE ALL ON DATABASE tofu_state FROM PUBLIC;
GRANT CONNECT ON DATABASE tofu_state TO codexia_state;
ALTER DATABASE tofu_state OWNER TO codexia_state;

-- Every re-run converges the State database to its owner alone: an explicit grant to any other role
-- (left by an operator, an earlier run or another component) is revoked, not only the PUBLIC default.
DO $$
DECLARE explicit_grant record;
BEGIN
  FOR explicit_grant IN
    SELECT DISTINCT a.grantee, a.privilege_type
    FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a
    WHERE d.datname = 'tofu_state' AND a.grantee <> 0 AND a.grantee <> d.datdba
  LOOP
    EXECUTE format('REVOKE %s ON DATABASE tofu_state FROM %I', explicit_grant.privilege_type, pg_get_userbyid(explicit_grant.grantee));
  END LOOP;
END
$$;

\connect tofu_state
SELECT coalesce(jsonb_agg(jsonb_build_object(
  'name', nspname, 'owner', nspowner,
  'acl', ARRAY(SELECT a::text FROM unnest(nspacl) a ORDER BY a::text)
) ORDER BY nspname), '[]'::jsonb)::text AS schema_before FROM pg_namespace WHERE nspname IN ('tofu', 'public') \gset

REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS tofu AUTHORIZATION codexia_state;
REVOKE ALL ON SCHEMA tofu FROM PUBLIC;
DO $$
DECLARE explicit_grant record;
BEGIN
  FOR explicit_grant IN
    SELECT DISTINCT a.grantee, a.privilege_type
    FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
    WHERE n.nspname IN ('tofu', 'public') AND a.grantee <> 0 AND a.grantee <> n.nspowner
  LOOP
    EXECUTE format('REVOKE %s ON SCHEMA tofu FROM %I', explicit_grant.privilege_type, pg_get_userbyid(explicit_grant.grantee));
    EXECUTE format('REVOKE %s ON SCHEMA public FROM %I', explicit_grant.privilege_type, pg_get_userbyid(explicit_grant.grantee));
  END LOOP;
END
$$;

SELECT jsonb_build_object(
  'role_exists', EXISTS (SELECT FROM pg_roles WHERE rolname = 'codexia_state'),
  'databases', (SELECT jsonb_agg(jsonb_build_object(
    'name', datname, 'owner', datdba,
    'acl', ARRAY(SELECT a::text FROM unnest(datacl) a ORDER BY a::text)
  ) ORDER BY datname) FROM pg_database WHERE datname IN ('codexia', 'tofu_state'))
)::text AS global_after \gset
SELECT coalesce(jsonb_agg(jsonb_build_object(
  'name', nspname, 'owner', nspowner,
  'acl', ARRAY(SELECT a::text FROM unnest(nspacl) a ORDER BY a::text)
) ORDER BY nspname), '[]'::jsonb)::text AS schema_after FROM pg_namespace WHERE nspname IN ('tofu', 'public') \gset

SELECT CASE WHEN :'global_before'::jsonb IS DISTINCT FROM :'global_after'::jsonb
                  OR :'schema_before'::jsonb IS DISTINCT FROM :'schema_after'::jsonb
            THEN 'STATE_BACKEND_CHANGED' ELSE 'STATE_BACKEND_UNCHANGED' END;
