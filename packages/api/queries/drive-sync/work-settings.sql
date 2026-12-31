WITH updated AS (
  UPDATE codexia_drive_sync.work
  SET auto_apply = COALESCE($3, auto_apply), paused = COALESCE($4, paused), version = version + 1
  WHERE project_id = $1 AND version = $2
  RETURNING project_id, auto_apply
),
-- Changes waiting while automatic application is off keep waiting after it is switched on again.
held AS (
  UPDATE codexia_drive_sync.candidate c SET approval_required = true
  FROM updated u WHERE c.project_id = u.project_id AND c.status = 'pending' AND NOT u.auto_apply
)
SELECT project_id FROM updated
