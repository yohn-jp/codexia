SELECT json_build_object(
    'clusterId', (SELECT system_identifier::text FROM pg_control_system()),
    'databaseOid', (SELECT oid::text FROM pg_database WHERE datname='codexia'),
    'appExists', EXISTS (SELECT FROM pg_database WHERE datname='codexia'),
    'rolesValid', EXISTS (SELECT FROM pg_roles WHERE rolname='codexia_admin' AND rolcanlogin AND rolsuper)
      AND EXISTS (SELECT FROM pg_roles r WHERE rolname='codexia' AND rolcanlogin AND NOT rolsuper
        AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid=r.oid OR member=r.oid)
        AND (NOT EXISTS (SELECT FROM pg_database WHERE datname='codexia')
          OR EXISTS (SELECT FROM pg_database d JOIN pg_roles o ON o.oid=d.datdba
            WHERE d.datname='codexia' AND o.rolname='codexia_owner')))
      AND EXISTS (SELECT FROM pg_roles WHERE rolname='codexia_owner' AND NOT rolcanlogin AND NOT rolinherit
        AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls));
