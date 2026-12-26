ALTER TABLE mcp_client_grant ADD COLUMN coauthor_project_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE mcp_client_grant ALTER COLUMN coauthor_project_ids DROP DEFAULT;
ALTER TABLE mcp_client_audit ADD COLUMN coauthor_project_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE mcp_client_audit ALTER COLUMN coauthor_project_ids DROP DEFAULT;
