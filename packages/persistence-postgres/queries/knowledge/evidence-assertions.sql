SELECT link.*
       FROM unnest($2::uuid[]) AS selected(evidence_id)
       CROSS JOIN LATERAL (
         SELECT item.* FROM assertion_evidence AS item
         WHERE item.project_id = $1 AND item.evidence_id = selected.evidence_id
         ORDER BY item.assertion_id, item.evidence_role LIMIT $3
       ) AS link
       ORDER BY link.evidence_id, link.assertion_id, link.evidence_role