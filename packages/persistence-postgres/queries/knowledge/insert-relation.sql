INSERT INTO knowledge_relation(project_id, id, source_id, target_id, type, attributes, validity, status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8) RETURNING *