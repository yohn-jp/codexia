SELECT link.*
         FROM unnest($2::uuid[]) AS selected(evidence_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM mention_link AS item
           WHERE item.project_id = $1 AND item.evidence_id = selected.evidence_id
           ORDER BY item.node_id LIMIT $3
         ) AS link
         ORDER BY link.evidence_id, link.node_id