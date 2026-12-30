UPDATE codexia_backup.runs SET state = 'BLOCKED', phase = 'blocked', reason_code = 'schedule_disabled', observed_at = clock_timestamp() WHERE id = $1
