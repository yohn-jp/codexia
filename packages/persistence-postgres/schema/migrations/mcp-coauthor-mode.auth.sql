ALTER TABLE IF EXISTS mcp_client_grant ADD COLUMN IF NOT EXISTS coauthor_project_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE IF EXISTS mcp_client_grant ALTER COLUMN coauthor_project_ids DROP DEFAULT;
ALTER TABLE IF EXISTS mcp_client_audit ADD COLUMN IF NOT EXISTS coauthor_project_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE IF EXISTS mcp_client_audit ALTER COLUMN coauthor_project_ids DROP DEFAULT;
