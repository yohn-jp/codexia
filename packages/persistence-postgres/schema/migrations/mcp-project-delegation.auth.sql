DO $migration$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['mcp_client_grant', 'mcp_client_audit', 'member_mcp_grant'] LOOP
    IF to_regclass(format('codexia_auth.%I', relation)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN delegations jsonb', relation);
      EXECUTE format($sql$
        UPDATE %I SET delegations = (
          SELECT coalesce(jsonb_object_agg(id, jsonb_build_object('compute', true, 'effects', jsonb_build_object(
            'manuscript', mode, 'structure', mode, 'metadata', mode, 'project-settings', mode, 'settings', 'propose', 'migration', 'propose'
          ))), '{}'::jsonb)
          FROM (SELECT id, CASE WHEN coauthor_project_ids ? id THEN 'apply' ELSE 'propose' END AS mode
                FROM jsonb_array_elements_text(project_ids) AS p(id)) AS permissions
        )
      $sql$, relation);
      EXECUTE format('ALTER TABLE %I ALTER COLUMN delegations SET NOT NULL, DROP COLUMN project_ids, DROP COLUMN coauthor_project_ids', relation);
    END IF;
  END LOOP;
END $migration$;
