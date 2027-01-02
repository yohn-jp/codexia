SELECT n.nspname AS schema, c.relname AS relation
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ANY($1) AND c.relkind IN ('r','p')
  ORDER BY n.nspname, c.relname
