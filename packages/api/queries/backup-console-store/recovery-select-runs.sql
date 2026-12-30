SELECT id, source_sha, manifest_sha256, observed_at FROM codexia_backup.runs WHERE state = 'REMOTE_VERIFIED' ORDER BY observed_at DESC LIMIT 1
