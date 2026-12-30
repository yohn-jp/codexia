SELECT source_sha, COALESCE(image_digest, candidate_image_digest) AS image_digest, manifest_sha256, state, evidence FROM codexia_backup.runs WHERE id = $1
