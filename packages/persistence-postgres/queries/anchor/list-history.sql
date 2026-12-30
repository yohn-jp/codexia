SELECT evidence_id, revision_id, from_utf16, to_utf16, status, recorded_at
       FROM anchor_history WHERE project_id = $1 AND evidence_id = $2 ORDER BY version DESC LIMIT $3