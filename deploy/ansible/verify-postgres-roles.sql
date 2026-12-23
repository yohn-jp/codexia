\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
DO $$
DECLARE
  administrator pg_roles%ROWTYPE;
  application pg_roles%ROWTYPE;
  database_owner pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO STRICT administrator
  FROM pg_roles
  WHERE rolname = 'codexia_admin';

  IF NOT administrator.rolcanlogin OR NOT administrator.rolsuper THEN
    RAISE EXCEPTION 'codexia_admin must remain the private login superuser';
  END IF;

  SELECT * INTO STRICT application
  FROM pg_roles
  WHERE rolname = 'codexia';

  IF NOT application.rolcanlogin
     OR application.rolsuper
     OR application.rolcreatedb
     OR application.rolcreaterole
     OR application.rolreplication
     OR application.rolbypassrls
     OR EXISTS (
       SELECT FROM pg_auth_members
       WHERE roleid = application.oid OR member = application.oid
     ) THEN
    RAISE EXCEPTION 'codexia must remain an unprivileged application login';
  END IF;

  SELECT * INTO STRICT database_owner
  FROM pg_roles
  WHERE rolname = 'codexia_owner';

  IF database_owner.rolcanlogin
     OR database_owner.rolsuper
     OR database_owner.rolcreatedb
     OR database_owner.rolcreaterole
     OR database_owner.rolreplication
     OR database_owner.rolbypassrls
     OR database_owner.rolinherit
     OR EXISTS (
       SELECT FROM pg_auth_members
       WHERE roleid = database_owner.oid OR member = database_owner.oid
     ) THEN
    RAISE EXCEPTION 'codexia_owner must remain an unprivileged NOLOGIN owner without memberships';
  END IF;

  IF (SELECT datdba FROM pg_database WHERE datname = 'codexia') <> database_owner.oid THEN
    RAISE EXCEPTION 'codexia_owner must own the codexia database, never the application login';
  END IF;

  -- Effective privileges: a NULL datacl still carries the built-in defaults.
  IF EXISTS (
    SELECT FROM pg_database d, aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) acl
    WHERE d.datname = 'codexia' AND acl.grantee <> d.datdba
      AND (acl.is_grantable OR acl.privilege_type = 'CREATE' OR (
        acl.grantee <> 0 AND pg_get_userbyid(acl.grantee) NOT IN
          ('codexia', 'codexia_auth_runtime', 'codexia_backup_api', 'codexia_backup_executor')))
  ) THEN
    RAISE EXCEPTION 'codexia database must grant no CREATE, grant option or unapproved role';
  END IF;

  IF EXISTS (
    SELECT FROM pg_namespace
    WHERE nspname = 'public' AND pg_get_userbyid(nspowner) <> 'pg_database_owner'
  ) THEN
    RAISE EXCEPTION 'public schema must remain owned by pg_database_owner';
  END IF;

  IF administrator.oid IN (application.oid, database_owner.oid) OR application.oid = database_owner.oid THEN
    RAISE EXCEPTION 'database administrator, owner and application roles must remain distinct';
  END IF;
END
$$;
COMMIT;
