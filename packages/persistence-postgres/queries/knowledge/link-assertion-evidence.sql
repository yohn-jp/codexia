INSERT INTO assertion_evidence(project_id, assertion_id, evidence_id, evidence_role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, assertion_id, evidence_id) DO UPDATE SET evidence_role = EXCLUDED.evidence_role
       WHERE $5::boolean OR assertion_evidence.evidence_role = EXCLUDED.evidence_role
       RETURNING *