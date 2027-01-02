SELECT EXISTS (
  SELECT 1 FROM codexia_auth."oauthResource" AS old
  WHERE old.identifier LIKE 'https://%/api' AND NOT EXISTS (
    SELECT 1 FROM codexia_auth."oauthResource" AS next WHERE next.identifier=regexp_replace(old.identifier, '/api$', '/mcp')
  )
  UNION ALL
  SELECT 1 FROM codexia_auth."oauthClientResource" AS link
  JOIN codexia_auth."oauthClient" AS client ON client."clientId"=link."clientId"
  WHERE link."resourceId" LIKE 'https://%/api' AND (
    client."clientDiscoveryId"='cimd' OR
    (client."tokenEndpointAuthMethod"='client_secret_post' AND NOT EXISTS (
      SELECT 1 FROM codexia_auth."oauthClientResource" AS next
      WHERE next."clientId"=link."clientId" AND next."resourceId"=regexp_replace(link."resourceId", '/api$', '/mcp')
    ))
  )
) AS pending
