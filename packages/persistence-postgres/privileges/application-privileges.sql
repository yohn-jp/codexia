-- Converge the administrator-owned database model. Run only by the protected administrator,
-- inside a transaction that has set codexia.owner_role and codexia.application_role.
-- The statements are idempotent and never create, drop or rewrite application data.
DO $$
DECLARE
  owner_name text := current_setting('codexia.owner_role');
  application_name text := current_setting('codexia.application_role');
  schema_name text;
  object record;
BEGIN
  IF owner_name = application_name THEN
    RAISE EXCEPTION 'owner and application roles must be distinct';
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_roles
    WHERE rolname = owner_name AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb
      AND NOT rolreplication AND NOT rolbypassrls AND NOT rolinherit
  ) THEN
    RAISE EXCEPTION 'owner role must be an unprivileged NOLOGIN NOINHERIT role';
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_roles
    WHERE rolname = application_name AND rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb
      AND NOT rolreplication AND NOT rolbypassrls
  ) THEN
    RAISE EXCEPTION 'application role must be an unprivileged login';
  END IF;
  IF EXISTS (
    SELECT FROM pg_auth_members m
    JOIN pg_roles r ON r.oid IN (m.roleid, m.member)
    WHERE r.rolname IN (owner_name, application_name)
  ) THEN
    RAISE EXCEPTION 'owner and application roles must not have role memberships';
  END IF;

  -- Database ownership belongs to the NOLOGIN owner, never to the runtime login.
  EXECUTE format('ALTER DATABASE %I OWNER TO %I', current_database(), owner_name);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), application_name);
  EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM %I', current_database(), application_name);

  FOREACH schema_name IN ARRAY ARRAY['public', 'codexia_job_history', 'codexia_activity', 'codexia_speaker_state'] LOOP
    -- A restored or previously application-owned schema converges to the owner role.
    IF schema_name <> 'public' THEN
      EXECUTE format('ALTER SCHEMA %I OWNER TO %I', schema_name, owner_name);
    END IF;
    FOR object IN
      SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = schema_name AND c.relkind IN ('r', 'p', 'S', 'v', 'm') AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = owner_name)
    LOOP
      EXECUTE format('ALTER %s %I.%I OWNER TO %I',
        CASE object.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END,
        schema_name, object.relname, owner_name);
    END LOOP;
    FOR object IN
      SELECT p.oid::regprocedure::text AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = schema_name AND p.prokind IN ('f', 'p') AND p.proowner <> (SELECT oid FROM pg_roles WHERE rolname = owner_name)
        AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    LOOP
      EXECUTE format('ALTER ROUTINE %s OWNER TO %I', object.signature, owner_name);
    END LOOP;

    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', schema_name, application_name);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', schema_name, application_name);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', schema_name, application_name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', schema_name, application_name);
  END LOOP;

  -- The ledger is only compared by the runtime; immutable Revisions and confirmed edit receipts are append-only.
  EXECUTE format('REVOKE ALL ON public.codexia_schema_migrations FROM %I', application_name);
  EXECUTE format('GRANT SELECT ON public.codexia_schema_migrations TO %I', application_name);
  EXECUTE format('REVOKE ALL ON public.document_revision FROM %I', application_name);
  EXECUTE format('GRANT SELECT, INSERT ON public.document_revision TO %I', application_name);
  EXECUTE format('REVOKE ALL ON public.edit_operation FROM %I', application_name);
  EXECUTE format('GRANT SELECT, INSERT ON public.edit_operation TO %I', application_name);
END
$$;
