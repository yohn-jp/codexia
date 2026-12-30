UPDATE module_record SET value = $4::jsonb, version = version + 1, updated_at = clock_timestamp()
          WHERE project_id = $1 AND module_id = $2 AND key = $3 AND version = $5 RETURNING *