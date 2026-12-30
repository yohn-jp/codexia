SELECT revision, state, reason_code, source_sha, manifest_sha256, evidence
FROM codexia_backup.runs WHERE id = $1 AND kind IN ('manual', 'scheduled')
