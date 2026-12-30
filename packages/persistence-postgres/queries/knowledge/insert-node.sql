INSERT INTO knowledge_node(project_id, id, type, name, attributes, status, deleted_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, CASE WHEN $6 = 'retired' THEN clock_timestamp() END)
         RETURNING *