import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CODEXIA_OWNER_SCOPE } from '@codexia/contracts';
import { createOAuthOwnerAuthenticator } from './oauth-owner.js';

test('owner OAuth distinguishes introspection outage from an inactive opaque token', async () => {
  const issuer = 'https://codexia.example/api/auth';
  const audience = 'https://codexia.example/api';
  const ownerSubject = 'fixture-owner';
  const clientId = 'codexia-ios';
  const token = 'synthetic-opaque-owner-token';
  const options = {
    issuer,
    audience,
    ownerSubject,
    requiredScopes: [CODEXIA_OWNER_SCOPE],
    allowedClientIds: [clientId],
    introspectAccessToken: async () => {
      throw new Error('Fixture introspection unavailable');
    },
  };

  const statusUnavailable = createOAuthOwnerAuthenticator(options);
  await assert.rejects(statusUnavailable.verify(token), { status: 503, code: 'OAUTH_TOKEN_STATUS_UNAVAILABLE' });

  const inactive = createOAuthOwnerAuthenticator({ ...options, introspectAccessToken: async () => ({ active: false }) });
  await assert.rejects(inactive.verify(token), { status: 401, code: 'OAUTH_TOKEN_INACTIVE' });
});
