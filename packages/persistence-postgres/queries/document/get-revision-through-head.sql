WITH RECURSIVE ancestry(id,parent_revision_id) AS (
          SELECT id,parent_revision_id FROM document_revision WHERE project_id=$1 AND document_id=$2 AND id=$4
          UNION ALL
          SELECT r.id,r.parent_revision_id FROM document_revision r JOIN ancestry a ON r.id=a.parent_revision_id
          WHERE r.project_id=$1 AND r.document_id=$2
        )
        SELECT r.* FROM document_revision r JOIN ancestry a ON r.id=a.id
        WHERE r.project_id=$1 AND r.document_id=$2 AND r.id=$3