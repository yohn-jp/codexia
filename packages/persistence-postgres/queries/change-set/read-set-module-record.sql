SELECT wanted.ordinal, target.version FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS wanted(module_id, key, ordinal)
      JOIN module_record target ON target.project_id = $1 AND target.module_id = wanted.module_id AND target.key = wanted.key
      FOR UPDATE OF target