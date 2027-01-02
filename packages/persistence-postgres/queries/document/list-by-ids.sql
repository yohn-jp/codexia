SELECT * FROM document WHERE project_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL
