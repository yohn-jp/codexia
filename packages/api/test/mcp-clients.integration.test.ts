import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { FIXTURE_MCP_CLIENT_ID, startBetterAuthFixture } from './fixtures/better-auth-server.js';

test('[TEST-AUTH-003-003] owner-managed MCP permissions apply without restart and removal revokes the grant', async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.equal(process.env.CODEXIA_AUTH_TEST_DISPOSABLE, '1');
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const fixture = await startBetterAuthFixture({
    databaseUrl,
    usePostgresPersistence: true,
    includeMcp: true,
    apiHostname: 'codexia-mcp-fixture.test',
  });
  t.after(() => fixture.close());
  const trusted = getCACertificates('default');
  assert.ok(fixture.tlsCaCertificate);
  setDefaultCACertificates([...trusted, fixture.tlsCaCertificate]);
  t.after(() => setDefaultCACertificates(trusted));
  const { apiOrigin, issuer, mcpProjectId, unassignedMcpProjectId } = fixture;
  assert.ok(mcpProjectId && unassignedMcpProjectId);

  const management = `${issuer}/codexia/owner-security/mcp-clients`;
  const owner = () => ({ cookie: fixture.ownerSessionCookie(), origin: apiOrigin });
  const list = async () => {
    const response = await fetch(management, { headers: owner() });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json()) as { revision: number; clients: { clientId: string; projectIds: string[] }[] };
  };
  const post = (operation: 'set' | 'remove', body: unknown, headers: Record<string, string> = owner()) =>
    fetch(`${management}/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const projects = async (accessToken: string) => {
    const response = await fetch(`${apiOrigin}/api/projects`, { headers: { authorization: `Bearer ${accessToken}` } });
    const body = (await response.json()) as { projects?: { id: string }[] };
    return { status: response.status, ids: body.projects?.map(project => project.id) };
  };

  assert.deepEqual(await list(), { revision: 1, clients: [{ clientId: FIXTURE_MCP_CLIENT_ID, projectIds: [mcpProjectId] }] });
  const token = await fixture.issueMcpAccessToken();
  assert.deepEqual(await projects(token.accessToken), { status: 200, ids: [mcpProjectId] });

  const valid = { clientId: FIXTURE_MCP_CLIENT_ID, projectIds: [unassignedMcpProjectId], revision: 1 };
  for (const [label, body, headers, status] of [
    ['MCP bearer', valid, { authorization: `Bearer ${token.accessToken}`, origin: apiOrigin }, 403],
    ['owner API bearer', valid, { authorization: `Bearer ${await fixture.issueOwnerAccessToken()}`, origin: apiOrigin }, 403],
    ['cross origin', valid, { cookie: fixture.ownerSessionCookie(), origin: 'https://attacker.example.test' }, 403],
    ['old revision', { ...valid, revision: 0 }, owner(), 412],
    ['missing project', { ...valid, projectIds: ['00000000-0000-4000-8000-00000000dead'] }, owner(), 400],
    ['no project', { ...valid, projectIds: [] }, owner(), 400],
    ['owner client', { ...valid, clientId: fixture.iosClientId }, owner(), 400],
    ['non-HTTPS client', { ...valid, clientId: 'http://mcp-client.example.com/oauth/client.json' }, owner(), 400],
  ] as const) {
    assert.equal((await post('set', body, { ...headers })).status, status, label);
  }
  await fixture.ageOwnerSession();
  assert.equal((await post('set', valid)).status, 403, 'stale re-authentication');
  await fixture.createFreshOwnerSession();
  assert.equal((await list()).revision, 1, 'rejected changes leave the list untouched');

  assert.equal((await post('set', valid)).status, 200);
  assert.deepEqual(await projects(token.accessToken), { status: 200, ids: [unassignedMcpProjectId] });

  assert.equal((await post('remove', { clientId: FIXTURE_MCP_CLIENT_ID, revision: 2 })).status, 200);
  assert.deepEqual((await list()).clients, []);
  assert.notEqual((await projects(token.accessToken)).status, 200, 'the removed client token is unusable');
  await assert.rejects(fixture.refreshMcpAccessToken(token.refreshToken), /MCP OAuth refresh failed/u);
  await assert.rejects(fixture.issueMcpAccessToken(), /OAuth authorization failed/u);

  // Permitting the client again never revives the revoked consent or tokens.
  assert.equal((await post('set', { ...valid, projectIds: [mcpProjectId], revision: 3 })).status, 200);
  assert.notEqual((await projects(token.accessToken)).status, 200);
  await assert.rejects(fixture.refreshMcpAccessToken(token.refreshToken), /MCP OAuth refresh failed/u);
  const renewed = await fixture.issueMcpAccessToken();
  assert.deepEqual(await projects(renewed.accessToken), { status: 200, ids: [mcpProjectId] });
});
