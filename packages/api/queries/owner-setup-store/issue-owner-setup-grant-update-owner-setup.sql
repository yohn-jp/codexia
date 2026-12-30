
      UPDATE owner_setup
      SET grant_id = $2, grant_digest = $3, issued_at = statement_timestamp(),
          expires_at = statement_timestamp() + interval '24 hours',
          revoked_at = CASE WHEN grant_id IS NOT NULL THEN clock_timestamp() ELSE revoked_at END
      WHERE id = $1 AND grant_id IS NOT DISTINCT FROM $4::text AND consumed_at IS NULL AND owner_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM "user") AND NOT EXISTS (SELECT 1 FROM "passkey")
        AND NOT EXISTS (SELECT 1 FROM "account") AND NOT EXISTS (SELECT 1 FROM "oauthClient")
      RETURNING expires_at
