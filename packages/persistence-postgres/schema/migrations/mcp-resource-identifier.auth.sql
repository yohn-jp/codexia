INSERT INTO "oauthResource" (id, identifier, name, "accessTokenTtl", "allowedScopes", disabled, "createdAt", "updatedAt", "policyVersion")
SELECT gen_random_uuid()::text, regexp_replace(identifier, '/api$', '/mcp'), 'Codexia MCP', "accessTokenTtl",
  '["offline_access", "mcp:read", "mcp:compute", "mcp:propose"]'::jsonb, disabled, now(), now(), "policyVersion"
FROM "oauthResource" WHERE identifier LIKE 'https://%/api'
ON CONFLICT (identifier) DO NOTHING;

-- Introspection answers only for resources its client is linked to; MCP clients move to the MCP resource.
INSERT INTO "oauthClientResource" (id, "clientId", "resourceId", "createdAt")
SELECT gen_random_uuid()::text, link."clientId", regexp_replace(link."resourceId", '/api$', '/mcp'), now()
FROM "oauthClientResource" AS link JOIN "oauthClient" AS client ON client."clientId" = link."clientId"
WHERE link."resourceId" LIKE 'https://%/api'
  AND (client."clientDiscoveryId" = 'cimd' OR client."tokenEndpointAuthMethod" = 'client_secret_post')
ON CONFLICT ("clientId", "resourceId") DO NOTHING;

DELETE FROM "oauthClientResource" AS link USING "oauthClient" AS client
WHERE client."clientId" = link."clientId" AND client."clientDiscoveryId" = 'cimd' AND link."resourceId" LIKE 'https://%/api';
