SELECT * FROM codexia_backup.operations
WHERE id = $1 AND kind = 'probe' AND state = 'PASSED' AND revision = $2
  AND observed_at > clock_timestamp() - make_interval(secs => $3)
