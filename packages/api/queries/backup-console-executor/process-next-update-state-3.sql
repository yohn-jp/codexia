UPDATE codexia_backup.state SET active_revision = $1, applied_at = clock_timestamp(),
           active_health = $2, active_usable = ($1::integer IS NOT NULL)
