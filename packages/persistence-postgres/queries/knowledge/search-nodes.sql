SELECT n.* FROM knowledge_node n
       WHERE n.project_id = $1 AND (n.deleted_at IS NULL OR $4::text = 'retired')
         AND ($2::text IS NULL OR lower(n.name) LIKE '%' || replace(replace(replace(lower($2), '!', '!!'), '%', '!%'), '_', '!_') || '%' ESCAPE '!'
           OR EXISTS (SELECT 1 FROM knowledge_alias a WHERE a.project_id = n.project_id AND a.node_id = n.id
             AND a.status IN ('proposed','confirmed','ambiguous')
             AND lower(a.surface) LIKE '%' || replace(replace(replace(lower($2), '!', '!!'), '%', '!%'), '_', '!_') || '%' ESCAPE '!'))
         AND ($3::text IS NULL OR n.type = $3)
         AND ($4::text IS NULL OR n.status = $4)
         AND ($5::text IS NULL OR (lower(n.name), n.id) > (lower($5), $6::uuid))
       ORDER BY lower(n.name), n.id LIMIT $7