INSERT INTO codexia_activity.writer (owner_key, project_id, device_type, writer_key, sequence, page_sequence)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (owner_key, project_id, device_type, writer_key) DO UPDATE SET sequence=EXCLUDED.sequence, page_sequence=EXCLUDED.page_sequence
