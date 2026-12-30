SELECT revision.id, revision.project_id, revision.document_id, revision.parent_revision_id, revision.sha256,
         revision.author_id, revision.created_at, left(revision.markdown, 701) AS markdown
       FROM document_revision AS revision
       WHERE revision.project_id = $1 AND revision.document_id = $2
         AND ($3::uuid IS NULL OR (revision.created_at, revision.id) < (
           SELECT cursor.created_at, cursor.id FROM document_revision AS cursor
           WHERE cursor.project_id = $1 AND cursor.document_id = $2 AND cursor.id = $3
         ))
       ORDER BY revision.created_at DESC, revision.id DESC LIMIT $4