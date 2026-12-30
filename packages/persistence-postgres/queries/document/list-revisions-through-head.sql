WITH RECURSIVE ancestry(id,parent_revision_id,created_at) AS (
         SELECT id,parent_revision_id,created_at FROM document_revision WHERE project_id=$1 AND document_id=$2 AND id=$5
         UNION ALL
         SELECT r.id,r.parent_revision_id,r.created_at FROM document_revision r JOIN ancestry a ON r.id=a.parent_revision_id
         WHERE r.project_id=$1 AND r.document_id=$2
       ), page AS (
         SELECT id FROM ancestry
         WHERE $3::uuid IS NULL OR (created_at, id) < (SELECT cursor.created_at, cursor.id FROM ancestry AS cursor WHERE cursor.id = $3)
         ORDER BY created_at DESC, id DESC LIMIT $4
       )
       SELECT revision.* FROM page JOIN document_revision AS revision
         ON revision.project_id = $1 AND revision.document_id = $2 AND revision.id = page.id
       ORDER BY revision.created_at DESC, revision.id DESC