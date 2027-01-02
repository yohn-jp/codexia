SELECT EXISTS (
  -- codexia_auth is the independent Better Auth authority and codexia_backup the independent operational journal.
  SELECT 1 FROM pg_namespace WHERE NOT $2::boolean AND nspname <> ALL ($1::text[])
    AND nspname NOT IN ('public', 'pg_catalog', 'information_schema', 'codexia_auth', 'codexia_backup')
    AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp_%'
  -- Namespace dependencies also cover collations, operators, operator classes/families, conversions and text search objects.
  UNION ALL SELECT 1 FROM pg_depend d JOIN pg_namespace n ON n.oid = d.refobjid
    WHERE d.refclassid = 'pg_namespace'::regclass AND n.nspname = ANY ($1::text[])
      AND d.classid IN ('pg_collation'::regclass, 'pg_operator'::regclass, 'pg_opclass'::regclass, 'pg_opfamily'::regclass,
        'pg_conversion'::regclass, 'pg_ts_config'::regclass, 'pg_ts_dict'::regclass, 'pg_ts_parser'::regclass, 'pg_ts_template'::regclass)
  UNION ALL SELECT 1 FROM pg_event_trigger
  UNION ALL SELECT 1 FROM pg_publication
  UNION ALL SELECT 1 FROM pg_foreign_server
  UNION ALL SELECT 1 FROM pg_foreign_data_wrapper
  UNION ALL SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql'
  UNION ALL SELECT 1 FROM pg_largeobject_metadata
) AS present
