UPDATE assertion SET proposition = $3::jsonb, modality = $4, perspective = $5, narrative_time = $6::jsonb,
           confidence = $7, status = $8, version = version + 1, updated_at = clock_timestamp()
         WHERE project_id = $1 AND id = $2 AND version = $9 RETURNING *