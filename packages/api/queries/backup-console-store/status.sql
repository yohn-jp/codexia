SELECT s.*,
   -- A request that nothing has started is unconfirmed, not failed.
   EXISTS (SELECT 1 FROM codexia_backup.operations WHERE state = 'QUEUED' AND created_at < clock_timestamp() - interval '5 minutes')
     OR EXISTS (SELECT 1 FROM codexia_backup.runs WHERE state = 'QUEUED' AND created_at < clock_timestamp() - interval '5 minutes')
     AS stalled,
   CASE WHEN o.id IS NOT NULL THEN jsonb_build_object(
     'operationId', o.id, 'requestId', o.request_id, 'revision', o.revision, 'status', o.state,
     'phase', o.kind, 'reasonCode', o.reason_code, 'observedAt', o.observed_at
   ) END AS operation,
   to_jsonb(manual_run) AS run,
   (SELECT to_jsonb(r) FROM codexia_backup.runs r WHERE r.state = 'REMOTE_VERIFIED'
    ORDER BY r.observed_at DESC LIMIT 1) AS last_verified_run,
   (SELECT jsonb_build_object('runId', r.id, 'sourceSha', d.source_sha, 'manifestSha256', d.manifest_sha256,
     'receiptSha256', d.receipt_sha256, 'observedAt', d.observed_at)
    FROM codexia_backup.restore_drills d JOIN codexia_backup.runs r ON r.id = d.run_id
    ORDER BY d.observed_at DESC LIMIT 1) AS last_restore_drill
FROM codexia_backup.state s
LEFT JOIN codexia_backup.operations o ON o.request_id = $1
LEFT JOIN codexia_backup.runs manual_run ON manual_run.request_id = $1 AND manual_run.kind = 'manual'
