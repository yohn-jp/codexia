INSERT INTO codexia_activity.cursor (owner_key, project_id, device_type, scene_id, sentence_offset, page_index, updated_at, current_writer, base_revision_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8)
         ON CONFLICT (owner_key, project_id, device_type) DO UPDATE SET
           scene_id=EXCLUDED.scene_id, sentence_offset=EXCLUDED.sentence_offset, page_index=EXCLUDED.page_index,
           updated_at=EXCLUDED.updated_at, current_writer=NULL, base_revision_id=EXCLUDED.base_revision_id
