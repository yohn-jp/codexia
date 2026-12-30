UPDATE document SET parent_id = CASE WHEN $4 THEN $5::uuid ELSE parent_id END,
       title = COALESCE($6, title), order_key = COALESCE($7, order_key), version = version + 1,
       updated_at = clock_timestamp() WHERE project_id = $1 AND id = $2 AND version = $3 AND deleted_at IS NULL RETURNING *