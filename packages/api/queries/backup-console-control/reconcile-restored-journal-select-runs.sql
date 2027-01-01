SELECT state, reason_code, manifest_sha256, evidence FROM codexia_backup.runs WHERE id = $1 FOR UPDATE
