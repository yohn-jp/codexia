SELECT * FROM change_set WHERE project_id = $1 AND COALESCE(provenance->>'source', '') <> ALL($2::text[])
       ORDER BY created_at DESC, id LIMIT $3 OFFSET $4