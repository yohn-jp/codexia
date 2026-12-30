SELECT order_key FROM document
         WHERE project_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL
         ORDER BY order_key DESC, id DESC LIMIT 1