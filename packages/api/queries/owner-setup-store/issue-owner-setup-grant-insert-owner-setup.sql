
        INSERT INTO owner_setup (id)
        SELECT $1
        WHERE NOT EXISTS (SELECT 1 FROM "user") AND NOT EXISTS (SELECT 1 FROM "account")
          AND NOT EXISTS (SELECT 1 FROM "passkey") AND NOT EXISTS (SELECT 1 FROM "session")
          AND NOT EXISTS (SELECT 1 FROM "verification") AND NOT EXISTS (SELECT 1 FROM "oauthClient")
        ON CONFLICT (id) DO NOTHING
