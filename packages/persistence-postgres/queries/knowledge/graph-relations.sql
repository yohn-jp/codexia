SELECT selected.node_id AS parent_node_id, relation.*
         FROM unnest($2::uuid[]) AS selected(node_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM knowledge_relation AS item
           WHERE item.project_id = $1 AND (item.source_id = selected.node_id OR item.target_id = selected.node_id)
           ORDER BY item.type, item.id LIMIT $3
         ) AS relation
         ORDER BY selected.node_id, relation.type, relation.id