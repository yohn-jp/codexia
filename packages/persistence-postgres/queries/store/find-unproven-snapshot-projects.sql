SELECT p.id
FROM project p
JOIN module_record snapshot ON snapshot.project_id = p.id
  AND snapshot.module_id = 'core.authority.snapshots'
  AND snapshot.key = 'snapshot:' || p.version
WHERE ($2::uuid IS NULL OR p.id = $2)
  AND ($3::uuid IS NULL OR p.id > $3)
  AND NOT EXISTS (
    SELECT 1 FROM module_record proof
    WHERE proof.project_id = snapshot.project_id AND proof.module_id = snapshot.module_id
      AND proof.key = 'proof:projection:' || $1::text || ':' || snapshot.key
      AND proof.value->'snapshotRecordVersion' = to_jsonb(snapshot.version)
  )
ORDER BY p.id LIMIT $4
