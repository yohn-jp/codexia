INSERT INTO knowledge_alias(project_id, id, node_id, surface, normalized, scope, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (project_id, id) DO UPDATE SET node_id = EXCLUDED.node_id, surface = EXCLUDED.surface,
         normalized = EXCLUDED.normalized, scope = EXCLUDED.scope, status = EXCLUDED.status, updated_at = clock_timestamp()
       RETURNING *