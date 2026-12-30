WITH RECURSIVE subtree AS (
        SELECT id FROM document WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL
        UNION
        SELECT child.id FROM document child JOIN subtree parent ON child.parent_id = parent.id
          WHERE child.project_id = $1 AND child.deleted_at IS NULL
      ) SELECT id FROM subtree