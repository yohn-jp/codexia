INSERT INTO assertion(project_id, id, proposition, modality, perspective, narrative_time, confidence, status)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7, $8) RETURNING *