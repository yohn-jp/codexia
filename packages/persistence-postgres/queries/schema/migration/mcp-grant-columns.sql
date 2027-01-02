SELECT c.relname AS name, array_agg(a.attname::text ORDER BY a.attname) AS columns
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  WHERE n.nspname='codexia_auth' AND c.relkind IN ('r','p') AND c.relname IN ('mcp_client_grant','mcp_client_audit','member_mcp_grant')
  GROUP BY c.relname
