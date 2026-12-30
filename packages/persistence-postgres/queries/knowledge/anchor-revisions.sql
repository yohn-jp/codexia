SELECT revision.* FROM unnest($2::uuid[], $3::uuid[]) AS requested(document_id, revision_id)
         JOIN document_revision AS revision
           ON revision.project_id = $1 AND revision.document_id = requested.document_id AND revision.id = requested.revision_id
         ORDER BY requested.document_id, requested.revision_id