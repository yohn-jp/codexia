-- A superset of the rows a hierarchy check can act on: parent records, retained reservations of either path, and
-- identity claims. The caller repeats the exact comparisons.
SELECT * FROM module_record
WHERE project_id = $1 AND module_id = $2
  AND (key = ANY($3::text[])
    OR value->>'metadataPath' = ANY($4::text[])
    OR value->>'manuscriptPath' = ANY($4::text[])
    OR value#>>'{metadata,id}' = ANY($5::text[]))
ORDER BY module_id, key
