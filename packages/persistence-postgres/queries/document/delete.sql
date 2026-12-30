UPDATE document SET deleted_at = clock_timestamp(), version = version + 1, updated_at = clock_timestamp()
       WHERE project_id = $1 AND id = $2 AND version = $3 AND deleted_at IS NULL RETURNING *