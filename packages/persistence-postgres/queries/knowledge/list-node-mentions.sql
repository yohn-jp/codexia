SELECT * FROM mention_link WHERE project_id = $1 AND node_id = $2
       ORDER BY updated_at DESC, evidence_id LIMIT $3