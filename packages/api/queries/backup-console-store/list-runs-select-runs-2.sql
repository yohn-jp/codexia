SELECT run.* FROM codexia_backup.runs run
       WHERE $1::uuid IS NULL OR (run.created_at, run.id) < (
         SELECT anchor.created_at, anchor.id FROM codexia_backup.runs anchor WHERE anchor.id = $1
       )
       ORDER BY run.created_at DESC, run.id DESC LIMIT $2
