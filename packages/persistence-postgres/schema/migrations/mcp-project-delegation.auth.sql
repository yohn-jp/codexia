DO $migration$ BEGIN
  IF to_regclass('codexia_auth.mcp_client_grant') IS NOT NULL THEN
ALTER TABLE mcp_client_grant ADD COLUMN delegations jsonb;
UPDATE mcp_client_grant SET delegations = (SELECT coalesce(jsonb_object_agg(id, jsonb_build_object('compute', true, 'effects', jsonb_build_object(
 'manuscript', mode, 'structure', mode, 'metadata', mode, 'project-settings', mode, 'settings', 'propose', 'migration', 'propose'
 ))), '{}'::jsonb) FROM (SELECT id, CASE WHEN coauthor_project_ids ? id THEN 'apply' ELSE 'propose' END AS mode FROM jsonb_array_elements_text(project_ids) AS p(id)) AS permissions);
ALTER TABLE mcp_client_grant ALTER COLUMN delegations SET NOT NULL, DROP COLUMN project_ids, DROP COLUMN coauthor_project_ids;
  END IF;
END $migration$;

DO $migration$ BEGIN
  IF to_regclass('codexia_auth.mcp_client_audit') IS NOT NULL THEN
ALTER TABLE mcp_client_audit ADD COLUMN delegations jsonb;
UPDATE mcp_client_audit SET delegations = (SELECT coalesce(jsonb_object_agg(id, jsonb_build_object('compute', true, 'effects', jsonb_build_object(
 'manuscript', mode, 'structure', mode, 'metadata', mode, 'project-settings', mode, 'settings', 'propose', 'migration', 'propose'
 ))), '{}'::jsonb) FROM (SELECT id, CASE WHEN coauthor_project_ids ? id THEN 'apply' ELSE 'propose' END AS mode FROM jsonb_array_elements_text(project_ids) AS p(id)) AS permissions);
ALTER TABLE mcp_client_audit ALTER COLUMN delegations SET NOT NULL, DROP COLUMN project_ids, DROP COLUMN coauthor_project_ids;
  END IF;
END $migration$;

DO $migration$ BEGIN
  IF to_regclass('codexia_auth.member_mcp_grant') IS NOT NULL THEN
ALTER TABLE member_mcp_grant ADD COLUMN delegations jsonb;
UPDATE member_mcp_grant SET delegations = (SELECT coalesce(jsonb_object_agg(id, jsonb_build_object('compute', true, 'effects', jsonb_build_object(
 'manuscript', mode, 'structure', mode, 'metadata', mode, 'project-settings', mode, 'settings', 'propose', 'migration', 'propose'
 ))), '{}'::jsonb) FROM (SELECT id, CASE WHEN coauthor_project_ids ? id THEN 'apply' ELSE 'propose' END AS mode FROM jsonb_array_elements_text(project_ids) AS p(id)) AS permissions);
ALTER TABLE member_mcp_grant ALTER COLUMN delegations SET NOT NULL, DROP COLUMN project_ids, DROP COLUMN coauthor_project_ids;
  END IF;
END $migration$;
