UPDATE mention_link SET status = 'proposed', updated_at = clock_timestamp()
       WHERE project_id = $1 AND evidence_id = ANY($2::uuid[]) AND status = 'confirmed'