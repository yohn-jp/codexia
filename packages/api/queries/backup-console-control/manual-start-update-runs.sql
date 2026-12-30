UPDATE codexia_backup.runs SET state = 'BLOCKED', phase = 'blocked', reason_code = 'maintenance_window_closed', observed_at = clock_timestamp() WHERE id = $1
