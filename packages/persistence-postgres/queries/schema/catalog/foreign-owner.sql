SELECT 1 FROM (
  SELECT c.relowner AS owner, n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  UNION ALL SELECT p.proowner, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  UNION ALL SELECT t.typowner, n.nspname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
) objects WHERE nspname = ANY($1) AND owner <> $2::regrole LIMIT 1
