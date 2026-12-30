UPDATE knowledge_relation SET source_id = $3, target_id = $4, type = $5,
           attributes = $6::jsonb, validity = $7::jsonb, status = $8, version = version + 1,
           updated_at = clock_timestamp()
         WHERE project_id = $1 AND id = $2 AND version = $9 RETURNING *