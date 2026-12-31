import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type TestContext, test } from 'node:test';
import Fastify, { type RouteHandlerMethod } from 'fastify';
import { parse } from 'yaml';
import { toFastifyRoutes } from '../src/fastify-schema.mjs';

const { routes, schemas } = toFastifyRoutes(parse(readFileSync(new URL('../openapi/codexia.openapi.yaml', import.meta.url), 'utf8')));

function registerBackupFixture(t: TestContext, method: 'GET' | 'PUT' | 'POST', url: string, handler: RouteHandlerMethod) {
  const route = routes.find(candidate => candidate.method === method && candidate.url === url);
  assert.ok(route, `missing generated route ${method} ${url}`);

  // Exercise the generated Backup Console schemas in an isolated Fastify app.
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  t.after(() => app.close());
  for (const schema of schemas) app.addSchema(schema);
  app.route({ method: route.method, url: route.url, schema: route.schema, handler });
  return app;
}

test('backup console declares its admission errors and configuration revision header', () => {
  const backupRoutes = routes.filter(route => route.operationId.startsWith('backup_console_'));
  assert.ok(backupRoutes.length > 0);
  for (const route of backupRoutes) {
    for (const status of ['401', '403', '503']) {
      assert.deepEqual(route.contentTypes[status], ['application/json'], `${route.operationId} ${status}`);
    }
  }
  for (const id of ['backup_console_config_get', 'backup_console_config_draft_put']) {
    const route = backupRoutes.find(candidate => candidate.operationId === id);
    assert.equal(route?.responseHeaders['200']?.etag?.schema.type, 'string', id);
  }
});

test('generated backup status query accepts an omitted or valid request ID and rejects malformed IDs', async t => {
  const url = '/api/console/backups/status';
  const queries: unknown[] = [];
  const app = registerBackupFixture(t, 'GET', url, async (request, reply) => {
    queries.push({ ...(request.query as object) });
    return reply.code(404).send({ error: 'BACKUP_OPERATION_NOT_FOUND', code: 'BACKUP_OPERATION_NOT_FOUND' });
  });
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404);
  const validIds = ['Abcdefghijklm_-1', 'x'.repeat(128)];
  for (const requestId of validIds) {
    const response = await app.inject({ method: 'GET', url: `${url}?requestId=${requestId}` });
    assert.equal(response.statusCode, 404, response.payload);
    assert.equal(response.json().code, 'BACKUP_OPERATION_NOT_FOUND');
  }
  assert.deepEqual(queries, [{}, ...validIds.map(requestId => ({ requestId }))]);
  for (const query of [
    'requestId=',
    `requestId=${'x'.repeat(15)}`,
    `requestId=${'x'.repeat(129)}`,
    'requestId=invalid-request-id%21',
    'requestId=valid-request-id&requestId=second-request-id',
    'unknown=valid-request-id',
  ]) {
    const response = await app.inject({ method: 'GET', url: `${url}?${query}` });
    assert.equal(response.statusCode, 400, response.payload);
    assert.equal(response.json().code, 'FST_ERR_VALIDATION');
  }
});

test('generated backup status schema serializes unset recovery observations without dropping operation details', async t => {
  const url = '/api/console/backups/status';
  const status = {
    activeRevision: null,
    enabled: false,
    status: 'DISABLED',
    degraded: false,
    appliedAt: null,
    lastVerifiedOffVmBackup: 'unknown',
    restoreDrill: 'unknown',
    staging: 'unknown',
    operation: {
      operationId: 'operation-1',
      requestId: 'request-1',
      revision: 2,
      status: 'QUEUED',
      phase: 'probe',
      reasonCode: null,
      observedAt: '2026-11-23T00:00:00.000Z',
    },
  };
  const route = routes.find(candidate => candidate.method === 'GET' && candidate.url === url);
  const responseSchema = route?.schema.response;
  assert.ok(responseSchema && typeof responseSchema === 'object' && '200' in responseSchema);
  assert.deepEqual(responseSchema['200'], { $ref: 'urn:codexia:http-contract:BackupStatusView' });
  const app = registerBackupFixture(t, 'GET', url, async () => status);

  const response = await app.inject({ method: 'GET', url });
  assert.equal(response.statusCode, 200, response.payload);
  assert.deepEqual(response.json(), status);
});

test('generated backup draft schema requires If-Match and serializes the stale revision error', async t => {
  const url = '/api/console/backups/config/draft';
  const payload = {
    provider: 's3-compatible',
    region: 'ap-northeast-1',
    endpoint: 'https://backup.example.test',
    resticPassword: 'R'.repeat(43),
    resticPasswordStoredExternally: true,
    bucket: 'backup-example',
    prefix: 'codexia',
    credentialMode: 'operator-role',
    offVmPolicy: 'required',
  };
  const config = {
    provider: 's3-compatible',
    endpoint: null,
    region: payload.region,
    bucket: payload.bucket,
    prefix: payload.prefix,
    credentialConfigured: true,
    scheduleWindowAvailable: false,
    googleDriveAvailable: false,
    revision: 3,
  };
  const staleRevision = { error: 'The backup configuration revision changed', code: 'STALE_REVISION', details: { revision: 2 } };
  let calls = 0;
  const app = registerBackupFixture(t, 'PUT', url, async (request, reply) => {
    calls++;
    if (request.headers['if-match'] === '"1"') {
      return reply.code(412).send({ ...staleRevision, fixtureOnly: true });
    }
    assert.equal(request.headers['if-match'], '"2"');
    return reply.code(200).send(config);
  });

  const missing = await app.inject({ method: 'PUT', url, payload });
  assert.equal(missing.statusCode, 400, missing.payload);
  assert.equal(missing.json().code, 'FST_ERR_VALIDATION');
  assert.equal(calls, 0);

  const stale = await app.inject({ method: 'PUT', url, headers: { 'If-Match': '"1"', 'X-Codexia-Csrf': '1' }, payload });
  assert.equal(stale.statusCode, 412, stale.payload);
  assert.deepEqual(stale.json(), staleRevision);

  const current = await app.inject({ method: 'PUT', url, headers: { 'If-Match': '"2"', 'X-Codexia-Csrf': '1' }, payload });
  assert.equal(current.statusCode, 200, current.payload);
  assert.deepEqual(current.json(), config);
});

const probeId = '3f1c9a52-7d0e-4b86-9a31-5c2d8e4f6a10';
const requestId = 'backup-request-0001';
const acceptedBodies = [
  {
    url: '/api/console/backups/config/probes',
    body: { revision: 3 },
    receipt: { probeId: 'p-1', state: 'queued', createdAt: '2026-11-23T00:00:00.000Z' },
  },
  {
    url: '/api/console/backups/config/activate',
    body: { revision: 3, probeId, confirmed: true },
    receipt: { operationId: 'op-1', state: 'queued', createdAt: '2026-11-23T00:00:00.000Z' },
  },
  {
    url: '/api/console/backups/config/disable',
    body: { revision: 3, confirmed: true },
    receipt: { operationId: 'op-2', state: 'queued', createdAt: '2026-11-23T00:00:00.000Z' },
  },
  {
    url: '/api/console/backups/runs',
    body: { maintenanceWindowId: 'window_1', confirmed: true },
    receipt: { runId: 'run-1', state: 'queued', createdAt: '2026-11-23T00:00:00.000Z' },
  },
];

for (const { url, body, receipt } of acceptedBodies) {
  test(`generated backup POST ${url} requires a typed closed body and a bounded Idempotency-Key`, async t => {
    let calls = 0;
    const app = registerBackupFixture(t, 'POST', url, async (_request, reply) => {
      calls++;
      return reply.code(202).send({ ...receipt, fixtureOnly: true });
    });
    const send = (headers: Record<string, string>, payload: unknown) =>
      app.inject({ method: 'POST', url, headers, payload: payload as object });
    const headers = { 'Idempotency-Key': requestId, 'X-Codexia-Csrf': '1' };

    for (const rejected of [
      await send({ 'X-Codexia-Csrf': '1' }, body),
      await send({ 'Idempotency-Key': requestId }, body),
      await send({ 'Idempotency-Key': 'short', 'X-Codexia-Csrf': '1' }, body),
      await send({ 'Idempotency-Key': 'a'.repeat(129), 'X-Codexia-Csrf': '1' }, body),
      await send({ 'Idempotency-Key': 'invalid key with spaces!', 'X-Codexia-Csrf': '1' }, body),
      await send(headers, {}),
      await send(headers, { ...body, unknown: true }),
      ...(Object.hasOwn(body, 'revision')
        ? [await send(headers, { ...body, revision: 0 }), await send(headers, { ...body, revision: 2147483648 })]
        : []),
      ...(Object.hasOwn(body, 'confirmed') ? [await send(headers, { ...body, confirmed: false })] : []),
      ...(Object.hasOwn(body, 'probeId') ? [await send(headers, { ...body, probeId: 'not-a-uuid' })] : []),
      ...(Object.hasOwn(body, 'maintenanceWindowId')
        ? [await send(headers, { ...body, maintenanceWindowId: '' }), await send(headers, { ...body, maintenanceWindowId: 'x'.repeat(65) })]
        : []),
    ]) {
      assert.equal(rejected.statusCode, 400, rejected.payload);
      assert.equal(rejected.json().code, 'FST_ERR_VALIDATION');
    }
    assert.equal(calls, 0);

    const accepted = await send(headers, body);
    assert.equal(accepted.statusCode, 202, accepted.payload);
    assert.deepEqual(accepted.json(), receipt);
  });
}
