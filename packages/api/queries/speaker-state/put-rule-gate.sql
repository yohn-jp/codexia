INSERT INTO codexia_speaker_state.rule_gate (project_id, project_version, engine_identity, identity, gate)
VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)
ON CONFLICT (project_id, project_version, engine_identity)
DO UPDATE SET identity=EXCLUDED.identity, gate=EXCLUDED.gate, applied_at=clock_timestamp()
