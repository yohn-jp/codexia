UPDATE knowledge_node SET type = $3, name = $4, attributes = $5::jsonb, status = $6,
         deleted_at = CASE WHEN $6 = 'retired' THEN coalesce(deleted_at, clock_timestamp()) ELSE NULL END,
         version = version + 1, updated_at = clock_timestamp()
       WHERE project_id = $1 AND id = $2 AND version = $7 RETURNING *