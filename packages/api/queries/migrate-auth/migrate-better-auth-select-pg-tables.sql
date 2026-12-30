SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.pg_tables WHERE schemaname = $1) AS pristine
