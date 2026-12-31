-- One authorization completion or disconnect at a time, until its transaction ends.
SELECT pg_advisory_xact_lock(hashtext('codexia:drive-sync-connection'))
