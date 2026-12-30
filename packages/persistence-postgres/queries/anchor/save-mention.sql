INSERT INTO mention_link(project_id, evidence_id, node_id, status, source, confidence, extractor_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (project_id, evidence_id, node_id) DO UPDATE SET status = EXCLUDED.status,
         source = EXCLUDED.source, confidence = EXCLUDED.confidence, extractor_version = EXCLUDED.extractor_version,
         updated_at = clock_timestamp()
       RETURNING *