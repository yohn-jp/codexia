INSERT INTO codexia_speaker_state.evaluation (project_id, project_version, engine_identity, identity, report)
VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)
ON CONFLICT (project_id, project_version, engine_identity)
DO UPDATE SET identity=EXCLUDED.identity, report=EXCLUDED.report, evaluated_at=clock_timestamp()
