SELECT mention.*
         FROM unnest($2::uuid[]) AS selected(node_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM mention_link AS item
           WHERE item.project_id = $1 AND item.node_id = selected.node_id
           ORDER BY item.updated_at DESC, item.evidence_id LIMIT $3
         ) AS mention
         ORDER BY mention.node_id, mention.updated_at DESC, mention.evidence_id