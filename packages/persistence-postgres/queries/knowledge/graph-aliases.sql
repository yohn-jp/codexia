SELECT selected.node_id AS parent_node_id, alias.*
         FROM unnest($2::uuid[]) AS selected(node_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM knowledge_alias AS item
           WHERE item.project_id = $1 AND item.node_id = selected.node_id
           ORDER BY item.normalized, item.id LIMIT $3
         ) AS alias
         ORDER BY selected.node_id, alias.normalized, alias.id