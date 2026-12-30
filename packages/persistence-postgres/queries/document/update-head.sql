UPDATE document SET head_revision_id = $4, version = version + 1, updated_at = clock_timestamp()
       WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL AND head_revision_id IS NOT DISTINCT FROM $3
       RETURNING *