SELECT run_id, source_sha, manifest_sha256, receipt_sha256, observed_at, api_ready FROM codexia_backup.restore_drills
       ORDER BY observed_at DESC LIMIT 1
