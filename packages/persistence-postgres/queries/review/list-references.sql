WITH reviews AS (
      SELECT 'core-proposal' AS kind, substring(key from 10) AS id, created_at FROM module_record
      WHERE project_id=$1 AND module_id=$2 AND key LIKE 'proposal:%'
        AND ($3::boolean OR NOT EXISTS (
          SELECT 1 FROM jsonb_path_query(value, '$.proposal.operations[*].writes[*].path') AS path(value)
          WHERE path.value #>> '{}' = ANY($4::text[])))
      UNION ALL
      SELECT 'native-change-set', id::text, created_at FROM change_set
      WHERE project_id=$1 AND ($3::boolean OR COALESCE(provenance->>'source','') <> $5)
    ) SELECT kind, id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM reviews
    WHERE $6::timestamptz IS NULL OR created_at < $6::timestamptz OR
       (created_at = $6::timestamptz AND (kind COLLATE "C", id COLLATE "C") > ($7::text COLLATE "C", $8::text COLLATE "C"))
    ORDER BY reviews.created_at DESC, kind COLLATE "C", id COLLATE "C" LIMIT $9