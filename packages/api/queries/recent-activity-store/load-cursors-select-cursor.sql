SELECT device_type, scene_id, base_revision_id, sentence_offset::text, page_index::text, updated_at, current_writer
       FROM codexia_activity.cursor WHERE owner_key=$1 AND project_id=$2
