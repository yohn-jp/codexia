
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint
        WHERE conrelid = 'codexia_auth.owner_setup'::regclass AND conname = 'owner_setup_installation'
      ) THEN
        ALTER TABLE codexia_auth.owner_setup ADD CONSTRAINT owner_setup_installation CHECK (
          id = 'first-owner' AND (
            (grant_id IS NULL AND grant_digest IS NULL AND issued_at IS NULL AND expires_at IS NULL)
            OR
            (grant_id IS NOT NULL AND grant_digest IS NOT NULL AND length(grant_digest) = 64
             AND issued_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at > issued_at)
          ) AND ((consumed_at IS NULL AND owner_id IS NULL) OR
                 (consumed_at IS NOT NULL AND owner_id IS NOT NULL AND grant_id IS NOT NULL))
        );
      END IF;
    END $$;
