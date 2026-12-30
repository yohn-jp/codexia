WITH RECURSIVE ancestry(id, document_id, parent_revision_id, created_at, position) AS (
         SELECT r.id, r.document_id, r.parent_revision_id, r.created_at, h.position
         FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY AS h(document_id, revision_id, position)
         JOIN document_revision r ON r.project_id = $1 AND r.document_id = h.document_id AND r.id = h.revision_id
         UNION ALL
         SELECT r.id, r.document_id, r.parent_revision_id, r.created_at, a.position
         FROM ancestry a JOIN document_revision r
           ON r.project_id = $1 AND r.document_id = a.document_id AND r.id = a.parent_revision_id
       )
       SELECT id, document_id, created_at FROM ancestry
       ORDER BY date_trunc('milliseconds', created_at) DESC, position, created_at DESC, id DESC LIMIT $4