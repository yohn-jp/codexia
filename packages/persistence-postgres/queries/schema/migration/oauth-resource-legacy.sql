SELECT EXISTS (
  SELECT 1 FROM codexia_auth."oauthResource" WHERE identifier LIKE 'https://%/api'
) AS legacy
