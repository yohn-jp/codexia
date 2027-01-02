import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { convergeBackupSchema, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { BackupConsoleControl } from '../src/backup-console-control.js';
import { BackupConsoleExecutor } from '../src/backup-console-executor.js';
import { type BackupPolicy, registerBackupConsole } from '../src/backup-console-routes.js';
import { BackupConsoleStore } from '../src/backup-console-store.js';
import { backupCredentialBinding, backupCredentialKeyId, sealBackupCredential } from '../src/backup-credential-envelope.js';
import { backupWakeHint } from '../src/backup-wake.js';
import { httpContract, httpContractSchemaController } from '../src/http-contract.js';
import { createServer } from '../src/server.js';
import { assertDisposableAuthFixtureDatabaseUrl, startBetterAuthFixture } from './fixtures/better-auth-server.js';

test('[TEST-AUTH-002-003] [TEST-OPS-004-001] [TEST-OPS-005-001] backup console requires owner proof, isolates credentials, and applies only verified executor results', async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'Set CODEXIA_AUTH_TEST_DATABASE_URL to a disposable PostgreSQL auth database');
  assertDisposableAuthFixtureDatabaseUrl(databaseUrl);
  const admin = new Pool({ connectionString: databaseUrl });
  const apiPool = new Pool({ connectionString: databaseUrl, options: '-c role=codexia_backup_api' });
  const workerPool = new Pool({ connectionString: databaseUrl, options: '-c role=codexia_backup_executor' });
  t.after(async () => {
    await Promise.all([apiPool.end(), workerPool.end()]);
    await admin.query('DROP SCHEMA IF EXISTS codexia_backup CASCADE');
    await admin.end();
  });
  // Production initializes the application schemas before the independent backup schema exists.
  await initializeFreshPostgresSchema(databaseUrl);
  await convergeBackupSchema(databaseUrl);
  const wakeDirectory = await mkdtemp(join(tmpdir(), 'codexia-backup-wake-'));
  t.after(() => rm(wakeDirectory, { recursive: true, force: true }));
  const wakeHint = join(wakeDirectory, 'pending');
  const api = new BackupConsoleStore(apiPool, backupWakeHint(wakeHint));
  assert.equal((await api.config()).revision, 0);
  await assert.rejects(apiPool.query('SELECT envelope FROM codexia_backup.credentials'), { code: '42501' });
  await assert.rejects(apiPool.query('UPDATE codexia_backup.state SET active_revision = NULL'), { code: '42501' });
  await assert.rejects(apiPool.query("UPDATE codexia_backup.operations SET state = 'PASSED'"), { code: '42501' });
  await assert.rejects(apiPool.query("UPDATE codexia_backup.runs SET state = 'REMOTE_VERIFIED'"), { code: '42501' });
  await assert.rejects(workerPool.query('UPDATE codexia_backup.state SET draft_revision = NULL'), { code: '42501' });

  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  let publishedKey = keys.publicKey;
  const keyId = backupCredentialKeyId(keys.publicKey);
  const privateKeys = new Map([[keyId, keys.privateKey]]);
  const draft = {
    provider: 's3-compatible',
    endpoint: 'https://backups.fixture.test',
    region: 'us-east-1',
    bucket: 'codexia-fixture',
    prefix: 'install/backup',
    credentialMode: 'sealed-access-key',
    offVmPolicy: 'secondary',
    accessKeyId: 'test-fixture-access-key',
    secretAccessKey: 'test-fixture-secret-key',
    resticPassword: 'R'.repeat(43),
    resticPasswordStoredExternally: true,
  } as const;
  const restoreDirectory = await mkdtemp(join(tmpdir(), 'codexia-restore-receipt-'));
  t.after(() => rm(restoreDirectory, { recursive: true, force: true }));
  const resticConfigDirectory = join(restoreDirectory, 'restic');
  const policy: BackupPolicy = {
    scheduleWindowId: 'fixture-window',
    maintenanceWindows: [
      {
        id: 'fixture-window',
        timeZone: 'UTC',
        daysOfWeek: [new Date().getUTCDay()],
        start: `${String(Math.floor(new Date().getUTCHours() / 6) * 6).padStart(2, '0')}:00`,
        durationMinutes: 360,
      },
    ],
    destinations: [
      {
        provider: draft.provider,
        endpoint: draft.endpoint,
        region: draft.region,
        bucket: draft.bucket,
        prefix: draft.prefix,
        credentialModes: ['sealed-access-key'],
      },
    ],
  };
  let probes = 0;
  const worker = new BackupConsoleExecutor({
    pool: workerPool,
    policy,
    privateKeys,
    resticConfigDirectory,
    async run(runId) {
      await admin.query(
        "UPDATE codexia_backup.runs SET state = 'REMOTE_VERIFIED', phase = 'complete', source_sha = $2, image_digest = $3, manifest_sha256 = $4, evidence = $5, observed_at = clock_timestamp() WHERE id = $1",
        [runId, 'a'.repeat(40), `sha256:${'b'.repeat(64)}`, 'c'.repeat(64), { offVmMethod: 's3', markerSha256: 'd'.repeat(64) }],
      );
    },
    async probe(revision, credential) {
      assert.ok('endpoint' in revision.destination);
      assert.equal(revision.destination.endpoint, draft.endpoint);
      assert.equal(credential.accessKeyId, draft.accessKeyId);
      assert.equal(credential.secretAccessKey, revision.revision < 3 ? draft.secretAccessKey : 'test-rotated-credential');
      probes++;
      return { state: 'PASSED', reason: null };
    },
  });
  const control = new BackupConsoleControl({
    pool: workerPool,
    policy,
    backupScript: '/unused',
  });
  const sourceSha = 'a'.repeat(40);
  const sourceDigest = `sha256:${'b'.repeat(64)}`;
  const candidateSha = 'c'.repeat(40);
  const candidateDigest = `sha256:${'d'.repeat(64)}`;
  await assert.rejects(control.deployStart(randomUUID(), sourceSha, sourceDigest, candidateSha, candidateDigest));
  // An interrupted host recovery must preserve the claim until the real runner reports idle.
  const orphan = randomUUID();
  let hostBusy = true;
  const hostBusyFailure = new Error('Host runner is busy');
  const recoveryWorker = new BackupConsoleExecutor({
    pool: workerPool,
    policy,
    privateKeys,
    probe: async () => {
      throw new Error('Unexpected probe during recovery');
    },
    run: async () => {
      throw new Error('Unexpected run during recovery');
    },
    recoverRuns: async () => {
      if (hostBusy) throw hostBusyFailure;
    },
  });
  await admin.query(
    "INSERT INTO codexia_backup.runs (id, request_id, kind, state, phase, maintenance_window_id) VALUES ($1::uuid, $2, 'manual', 'RUNNING', 'starting', 'fixture-window')",
    [orphan, orphan],
  );
  await assert.rejects(recoveryWorker.processNext(), error => error === hostBusyFailure);
  assert.equal((await api.run(orphan)).status, 'RUNNING');
  hostBusy = false;
  await recoveryWorker.processNext();
  assert.equal((await api.run(orphan)).reasonCode, 'runner_not_started');
  await admin.query('DELETE FROM codexia_backup.runs WHERE id = $1', [orphan]);
  await worker.processNext();
  const fixture = await startBetterAuthFixture({
    databaseUrl,
    usePostgresPersistence: true,
    includeMcp: true,
    apiHostname: 'codexia-mcp-fixture.test',
    createApiServer: options => createServer({ ...options, backupConsole: { store: api, policy, publicKeyPem: publishedKey } }),
  });
  t.after(() => fixture.close());
  const base = `${fixture.apiOrigin}/api/console/backups`;
  const cookie = fixture.ownerSessionCookie();
  const writeHeaders = { cookie, origin: fixture.apiOrigin, 'x-codexia-csrf': '1', 'content-type': 'application/json' };
  const put = (body: unknown, etag = '"0"', headers = writeHeaders) =>
    fetch(`${base}/config/draft`, {
      method: 'PUT',
      headers: { ...headers, 'if-match': etag },
      body: JSON.stringify(body),
    });
  const post = (kind: string, body: unknown, id = randomUUID()) =>
    fetch(`${base}/config/${kind}`, {
      method: 'POST',
      headers: { ...writeHeaders, 'idempotency-key': id },
      body: JSON.stringify(body),
    });
  const get = (path: string) => fetch(base + path, { headers: { cookie } });

  const principals: Record<string, string>[] = [
    {},
    { authorization: `Bearer ${await fixture.issueOwnerAccessToken()}` },
    { authorization: `Bearer ${(await fixture.issueMcpAccessToken()).accessToken}` },
    { 'x-codexia-setup-key': 'fixture-setup', cookie: 'codexia_setup=fixture' },
    { 'x-codexia-share-token': 'fixture-share' },
    { 'cf-access-jwt-assertion': 'fixture-edge-ci' },
  ];
  const routes = [
    ['GET', '/status'],
    ['GET', '/config'],
    ['PUT', '/config/draft'],
    ['POST', '/config/probes'],
    ['GET', `/config/probes/${randomUUID()}`],
    ['POST', '/config/activate'],
    ['POST', '/config/disable'],
    ['POST', '/runs'],
    ['GET', '/runs'],
    ['GET', `/runs/${randomUUID()}`],
    ['GET', '/recovery'],
  ];
  for (const [method, path] of routes) {
    for (const principal of principals) {
      const response = await fetch(base + path, { method, headers: { ...principal, origin: fixture.apiOrigin } });
      assert.ok([401, 403].includes(response.status), `${method} ${path} ${response.status}`);
      await response.text();
    }
  }
  // The declared 413/415 ApiError responses are emitted by the real plugin for every write operation.
  for (const [method, leaf, limit] of [
    ['PUT', '/config/draft', 16_384],
    ['POST', '/config/probes', 4096],
    ['POST', '/config/activate', 4096],
    ['POST', '/config/disable', 4096],
    ['POST', '/runs', 4096],
  ] as const) {
    const headers = { ...writeHeaders, 'idempotency-key': randomUUID(), 'if-match': '"0"' };
    const unsupported = await fetch(base + leaf, { method, headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(unsupported.status, 415, `${method} ${leaf} media type`);
    assert.deepEqual(await unsupported.json(), { error: 'JSON_REQUIRED', code: 'JSON_REQUIRED' });
    const oversized = await fetch(base + leaf, { method, headers, body: JSON.stringify({ padding: 'x'.repeat(limit + 1) }) });
    assert.equal(oversized.status, 413, `${method} ${leaf} body limit`);
    assert.deepEqual(await oversized.json(), { error: 'BACKUP_INPUT_INVALID', code: 'BACKUP_INPUT_INVALID' });
  }
  // The actual route must reject malformed wire inputs before invoking its store.
  for (const [leaf, body, id] of [
    ['/config/probes', { revision: 0 }, randomUUID()],
    ['/config/probes', { revision: '1' }, randomUUID()],
    ['/config/probes', { revision: 2147483648 }, randomUUID()],
    ['/config/probes', { revision: 1, unknown: true }, randomUUID()],
    ['/config/probes', { revision: 1 }, 'short'],
    ['/config/activate', { revision: 1, probeId: 'not-a-uuid', confirmed: true }, randomUUID()],
    ['/config/activate', { revision: 1, probeId: '00000000-0000-0000-0000-000000000000', confirmed: true }, randomUUID()],
    ['/config/activate', { revision: 1, probeId: 'f47ac10b-58cc-0000-8000-0c0c0c0c0c0c', confirmed: true }, randomUUID()],
    ['/config/disable', { revision: 1, confirmed: false }, randomUUID()],
    ['/runs', { maintenanceWindowId: 'invalid window', confirmed: true }, randomUUID()],
    ['/runs', { maintenanceWindowId: 'fixture-window', confirmed: false }, randomUUID()],
  ] as const) {
    const invalid = await fetch(base + leaf, {
      method: 'POST',
      headers: { ...writeHeaders, 'idempotency-key': id },
      body: JSON.stringify(body),
    });
    assert.equal(invalid.status, 422, leaf);
    assert.deepEqual(await invalid.json(), { error: 'BACKUP_INPUT_INVALID', code: 'BACKUP_INPUT_INVALID' });
  }
  assert.equal((await put(draft, '"0"', { ...writeHeaders, origin: 'https://other.example.test' })).status, 403);
  assert.equal((await put(draft, '"0"', { ...writeHeaders, 'x-codexia-csrf': '' })).status, 403);
  assert.equal((await put({ ...draft, endpoint: 'https://169.254.169.254' })).status, 422);
  assert.equal((await put({ ...draft, prefix: 'install/backup-other' })).status, 422);
  assert.equal((await put({ ...draft, staging: '/tmp/override' })).status, 422);
  const { resticPasswordStoredExternally: _passwordStoredExternally, ...unconfirmedDraft } = draft;
  const unconfirmedPassword = await put(unconfirmedDraft);
  assert.equal(unconfirmedPassword.status, 422);
  assert.equal((await unconfirmedPassword.json()).code, 'BACKUP_RECOVERY_PASSWORD_CONFIRMATION_REQUIRED');
  const { endpoint: _endpoint, ...withoutEndpoint } = draft;
  for (const body of [
    withoutEndpoint,
    { ...draft, bucket: 'codexia..fixture' },
    { ...draft, bucket: '192.168.0.1' },
    { ...draft, addressing: 'virtual-hosted-style' },
    { ...withoutEndpoint, provider: 'aws-s3', bucket: 'codexia.fixture' },
    { ...withoutEndpoint, provider: 'aws-s3', endpoint: draft.endpoint },
    { ...withoutEndpoint, provider: 'aws-s3', region: undefined },
  ]) {
    assert.equal((await put(body)).status, 422, JSON.stringify(body));
  }
  for (const path of ['/config/probes/not-a-uuid', '/runs/not-a-uuid']) assert.equal((await get(path)).status, 404, path);
  for (const query of ['limit=0', 'limit=101', 'limit=x', 'cursor=not-a-uuid', 'unknown=1']) {
    assert.equal((await get(`/runs?${query}`)).status, 422, query);
  }
  for (const outOfScope of ['/restore', '/config/iam']) {
    assert.equal((await get(outOfScope)).status, 404);
  }
  const concurrent = await Promise.all([put(draft), put(draft)]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 412]);
  const saved = concurrent.find(response => response.status === 200);
  assert.ok(saved);
  assert.equal(saved.headers.get('etag'), '"1"');
  assert.equal(saved.headers.get('cache-control'), 'no-store');
  const configText = await saved.text();
  for (const value of [draft.accessKeyId, draft.secretAccessKey, draft.resticPassword, draft.endpoint, draft.bucket, 'encryptedKey']) {
    assert.ok(!configText.includes(value));
  }
  const {
    rows: [stored],
  } = await admin.query<{ envelope: unknown }>('SELECT envelope FROM codexia_backup.credentials');
  assert.ok(stored && !JSON.stringify(stored.envelope).includes(draft.secretAccessKey));
  await convergeBackupSchema(databaseUrl);
  assert.equal((await api.config()).revision, 1);
  assert.ok((await admin.query('SELECT envelope FROM codexia_backup.credentials')).rowCount === 1);

  const probeKey = randomUUID();
  const queued = await post('probes', { revision: 1 }, probeKey);
  assert.equal(queued.status, 202);
  const { probeId } = (await queued.json()) as { probeId: string };
  assert.equal((await post('activate', { revision: 1, probeId, confirmed: true })).status, 409);
  // The committed request leaves only an empty hint, a resend restores a consumed one, and an unstarted request is visible.
  assert.equal(await readFile(wakeHint, 'utf8'), '');
  await rm(wakeHint);
  assert.equal((await post('probes', { revision: 1 }, probeKey)).status, 202);
  assert.equal(await readFile(wakeHint, 'utf8'), '');
  assert.equal((await (await get('/status')).json()).degraded, false);
  await admin.query("UPDATE codexia_backup.operations SET created_at = now() - interval '6 minutes' WHERE id = $1", [probeId]);
  assert.equal((await (await get('/status')).json()).degraded, true);
  assert.equal(await worker.processNext(), true);
  assert.equal((await (await get(`/config/probes/${probeId}`)).json()).status, 'PASSED');
  assert.equal((await (await get('/status')).json()).activeRevision, null);

  assert.equal((await put(draft, '"1"')).status, 200);
  assert.equal((await post('activate', { revision: 2, probeId, confirmed: true })).status, 409);
  assert.equal((await post('probes', { revision: 1 })).status, 412);
  const current = await post('probes', { revision: 2 });
  assert.equal(current.status, 202);
  const { probeId: currentProbe } = (await current.json()) as { probeId: string };
  await worker.processNext();
  const activationRequest = randomUUID();
  const activation = { revision: 2, probeId: currentProbe, confirmed: true };
  const statusQuery = `/status?${new URLSearchParams({ requestId: activationRequest })}`;
  const accepted = await post('activate', activation, activationRequest);
  assert.equal(accepted.status, 202);
  // The server accepted the POST, but the caller loses the receipt before reading it.
  await accepted.body?.cancel();
  const queuedLookup = await get(statusQuery);
  assert.equal(queuedLookup.status, 200);
  const queuedActivation = await queuedLookup.json();
  assert.equal(queuedActivation.activeRevision, null);
  assert.equal(queuedActivation.operation.requestId, activationRequest);
  assert.equal(queuedActivation.operation.status, 'QUEUED');
  assert.equal(queuedActivation.operation.phase, 'activate');
  const replay = await post('activate', activation, activationRequest);
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).operationId, queuedActivation.operation.operationId);
  assert.equal((await post('activate', activation)).status, 409);
  const overview = await get('/status');
  assert.equal(overview.status, 200);
  const overviewBody = await overview.json();
  assert.equal(overviewBody.activeRevision, null);
  assert.equal(overviewBody.operation, undefined);
  await worker.processNext();
  const appliedLookup = await get(statusQuery);
  assert.equal(appliedLookup.status, 200);
  const active = await appliedLookup.json();
  assert.equal(active.activeRevision, 2);
  assert.equal(active.operation.operationId, queuedActivation.operation.operationId);
  assert.equal(active.operation.requestId, activationRequest);
  assert.equal(active.operation.status, 'APPLIED');
  const deployRunId = randomUUID();
  await assert.rejects(control.deployStart(deployRunId, sourceSha, '-', candidateSha, candidateDigest));
  assert.equal(await control.deployStart(deployRunId, sourceSha, sourceDigest, candidateSha, candidateDigest), deployRunId);
  assert.equal(await control.deployStart(deployRunId, sourceSha, sourceDigest, candidateSha, candidateDigest), deployRunId);
  await assert.rejects(control.deployStart(deployRunId, sourceSha, sourceDigest, sourceSha, candidateDigest));
  const {
    rows: [deployRun],
  } = await workerPool.query(
    'SELECT revision, source_sha, image_digest, candidate_source_sha, candidate_image_digest FROM codexia_backup.runs WHERE id = $1',
    [deployRunId],
  );
  assert.deepEqual(deployRun, {
    revision: 2,
    source_sha: sourceSha,
    image_digest: sourceDigest,
    candidate_source_sha: candidateSha,
    candidate_image_digest: candidateDigest,
  });
  await control.deployFail(deployRunId, 'fixture_complete');
  assert.equal(active.lastVerifiedOffVmBackup, 'unknown');
  assert.equal(probes, 3);

  privateKeys.delete(keyId);
  await worker.processNext();
  assert.equal((await (await get('/status')).json()).degraded, true);
  assert.equal((await post('probes', { revision: 2 })).status, 409);
  assert.equal((await post('disable', { revision: 2, confirmed: true })).status, 202);
  assert.equal((await (await get('/status')).json()).activeRevision, 2);
  await worker.processNext();
  assert.equal((await (await get('/status')).json()).activeRevision, null);

  const rotated = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  privateKeys.set(backupCredentialKeyId(rotated.publicKey), rotated.privateKey);
  publishedKey = rotated.publicKey;
  await worker.processNext();
  await fixture.restartApi();
  assert.equal((await put({ ...draft, secretAccessKey: 'test-rotated-credential', offVmPolicy: 'required' }, '"2"')).status, 200);
  assert.equal((await post('probes', { revision: 3 })).status, 202);
  const {
    rows: [rotationProbe],
  } = await admin.query<{ id: string }>("SELECT id FROM codexia_backup.operations WHERE kind = 'probe' AND revision = 3");
  assert.ok(rotationProbe);
  await worker.processNext();
  assert.equal((await post('activate', { revision: 3, probeId: rotationProbe.id, confirmed: true })).status, 202);
  await worker.processNext();
  assert.equal((await (await get('/status')).json()).activeRevision, 3);
  assert.equal((await post('disable', { revision: 3, confirmed: true })).status, 409);
  const missing = await get('/status?requestId=unrecognized-request-id');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'BACKUP_OPERATION_NOT_FOUND', code: 'BACKUP_OPERATION_NOT_FOUND' });
  for (const query of ['requestId=', 'requestId=invalid-request-id%21', `requestId=${'x'.repeat(129)}`]) {
    const invalid = await get(`/status?${query}`);
    assert.equal(invalid.status, 422);
    assert.deepEqual(await invalid.json(), { error: 'BACKUP_INPUT_INVALID', code: 'BACKUP_INPUT_INVALID' });
  }
  assert.equal(
    (await put({ ...draft, secretAccessKey: 'test-rotated-credential', offVmPolicy: 'required', retentionRequest: { days: 30 } }, '"3"'))
      .status,
    200,
  );
  const retentionProbe = await post('probes', { revision: 4 });
  assert.equal(retentionProbe.status, 202);
  const { probeId: retentionProbeId } = (await retentionProbe.json()) as { probeId: string };
  await worker.processNext();
  assert.equal((await (await get(`/config/probes/${retentionProbeId}`)).json()).status, 'PASSED');
  const rejectedActivation = await post('activate', { revision: 4, probeId: retentionProbeId, confirmed: true });
  assert.equal(rejectedActivation.status, 409);
  assert.equal((await rejectedActivation.json()).code, 'BACKUP_RETENTION_UNVERIFIED');
  assert.equal((await (await get('/status')).json()).activeRevision, 3);
  await workerPool.query("UPDATE codexia_backup.operations SET observed_at = now() - interval '20 minutes' WHERE id = $1", [
    retentionProbeId,
  ]);
  assert.equal((await post('activate', { revision: 4, probeId: retentionProbeId, confirmed: true })).status, 409);

  const retainedWorker = new BackupConsoleExecutor({
    pool: workerPool,
    policy,
    privateKeys,
    resticConfigDirectory,
    run: async () => {
      throw new Error('Unexpected run');
    },
    probe: async () => ({ state: 'PASSED', reason: null, evidence: { retentionPolicyDryRun: true } }),
  });
  const freshProbe = await post('probes', { revision: 4 });
  const { probeId: freshProbeId } = (await freshProbe.json()) as { probeId: string };
  assert.equal(await retainedWorker.processNext(), true);
  assert.equal((await post('activate', { revision: 4, probeId: freshProbeId, confirmed: true })).status, 202);
  assert.equal(await retainedWorker.processNext(), true);
  assert.equal((await (await get('/status')).json()).activeRevision, 4);
  await worker.processNext();

  const manifestSha = 'c'.repeat(64);
  const interruptedRun = randomUUID();
  await control.deployStart(interruptedRun, sourceSha, sourceDigest, candidateSha, candidateDigest);
  await control.deployInterrupted(interruptedRun);
  assert.equal((await api.run(interruptedRun)).status, 'UNKNOWN');
  await admin.query('DELETE FROM codexia_backup.runs WHERE id = $1', [interruptedRun]);

  await admin.query(
    "UPDATE codexia_backup.revisions SET destination = jsonb_set(destination, '{schedule}', $1::jsonb) WHERE revision = 4",
    ['"maintenance-window"'],
  );
  const scheduledId = randomUUID();
  assert.equal(await control.scheduledStart(scheduledId, '4', sourceSha, sourceDigest), '4');
  assert.equal(await control.scheduledStart(randomUUID(), '4', sourceSha, sourceDigest), 'already');
  const scheduled = (
    await workerPool.query('SELECT kind, state, maintenance_window_id, schedule_slot_key FROM codexia_backup.runs WHERE id = $1', [
      scheduledId,
    ])
  ).rows[0];
  assert.equal(scheduled.kind, 'scheduled');
  assert.equal(scheduled.state, 'RUNNING');
  assert.equal(scheduled.maintenance_window_id, 'fixture-window');
  assert.match(scheduled.schedule_slot_key, /^codexia-schedule\/v1:fixture-window:\d{4}-\d{2}-\d{2}$/u);
  await admin.query('DELETE FROM codexia_backup.runs WHERE id = $1', [scheduledId]);
  await admin.query(
    "UPDATE codexia_backup.revisions SET destination = jsonb_set(destination, '{schedule}', $1::jsonb) WHERE revision = 4",
    ['"disabled"'],
  );

  const runRequestId = randomUUID();
  const runStatusQuery = `/status?${new URLSearchParams({ requestId: runRequestId })}`;
  const runBody = { maintenanceWindowId: 'fixture-window', confirmed: true };
  const runResponse = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...writeHeaders, 'idempotency-key': runRequestId },
    body: JSON.stringify(runBody),
  });
  assert.equal(runResponse.status, 202);
  // Lose the accepted response before reading its run ID.
  await runResponse.body?.cancel();
  const runLookup = await get(runStatusQuery);
  assert.equal(runLookup.status, 200);
  const queuedRun = await runLookup.json();
  assert.equal(queuedRun.operation, undefined);
  assert.equal(queuedRun.run.requestId, runRequestId);
  assert.equal(queuedRun.run.status, 'QUEUED');
  const runReplay = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...writeHeaders, 'idempotency-key': runRequestId },
    body: JSON.stringify(runBody),
  });
  assert.equal(runReplay.status, 202);
  const runReceipt = (await runReplay.json()) as { runId: string; state: string };
  assert.equal(runReceipt.runId, queuedRun.run.runId);
  assert.equal(runReceipt.state, 'queued');
  const queuedRunDetail = await get(`/runs/${runReceipt.runId}`);
  assert.equal(queuedRunDetail.status, 200);
  assert.deepEqual(queuedRun.run, await queuedRunDetail.json());
  const runHistory = (await (await get('/runs')).json()) as { runs: Array<{ runId: string; status: string }> };
  assert.ok(runHistory.runs.some(run => run.runId === runReceipt.runId && run.status === 'QUEUED'));
  assert.equal(await worker.processNext(), true);
  const finalRunLookup = await get(runStatusQuery);
  assert.equal(finalRunLookup.status, 200);
  const finalRun = (await finalRunLookup.json()).run;
  const finalRunDetail = await get(`/runs/${runReceipt.runId}`);
  assert.equal(finalRunDetail.status, 200);
  assert.equal(finalRun.status, 'REMOTE_VERIFIED');
  assert.deepEqual(finalRun, await finalRunDetail.json());
  assert.equal((await (await get('/status')).json()).run, undefined);

  const historyIds = [
    '00000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000001',
  ];
  await admin.query(
    `INSERT INTO codexia_backup.runs (id, request_id, kind, maintenance_window_id, state, created_at)
     SELECT id, id::text, 'manual', 'fixture-window', 'FAILED',
       '2024-01-01T00:00:00.000001Z'::timestamptz + ((ordinality = 1)::integer * interval '1 microsecond')
     FROM unnest($1::uuid[]) WITH ORDINALITY AS fixture(id, ordinality)`,
    [historyIds],
  );
  let historyPagePath = '/runs?limit=1';
  for (const runId of [runReceipt.runId, deployRunId, ...historyIds]) {
    const response = await get(historyPagePath);
    assert.equal(response.status, 200);
    const page = (await response.json()) as { runs: Array<{ runId: string }>; nextCursor: string | null };
    assert.deepEqual(
      page.runs.map(run => run.runId),
      [runId],
    );
    if (runId === historyIds.at(-1)) {
      assert.equal(page.nextCursor, null);
    } else {
      assert.ok(page.nextCursor);
      historyPagePath = `/runs?limit=1&cursor=${encodeURIComponent(page.nextCursor)}`;
    }
  }
  // A syntactically valid but absent cursor must not silently terminate the history.
  // The first page above proved that runs exist, so an empty 200 would lose history.
  const absentCursor = await get('/runs?limit=1&cursor=00000000-0000-4000-8000-ffffffffffff');
  assert.equal(absentCursor.status, 422);
  assert.equal((await absentCursor.json()).code, 'BACKUP_CURSOR_INVALID');
  assert.equal(typeof (await (await get('/status')).json()).lastVerifiedOffVmBackup.manifestSha256, 'string');
  assert.deepEqual((await get('/recovery').then(response => response.json())).missingConditions, [
    'independent_restore_drill_for_latest_backup',
  ]);
  const restoreReceipt = join(restoreDirectory, 'receipt.json');
  const resticProof = {
    offVmMethod: 'restic',
    repositoryId: '1'.repeat(64),
    snapshotId: '2'.repeat(64),
    databaseFingerprint: 'f'.repeat(64),
    dumpSha256: 'c'.repeat(64),
  };
  await admin.query('UPDATE codexia_backup.runs SET evidence = $2 WHERE id = $1', [runReceipt.runId, resticProof]);
  const independentResticReceipt = {
    format: 'codexia-restore-receipt/v2',
    repositoryId: resticProof.repositoryId,
    snapshotId: resticProof.snapshotId,
    databaseFingerprint: resticProof.databaseFingerprint,
    dumpSha256: resticProof.dumpSha256,
    databaseLogicalSha256: resticProof.databaseFingerprint,
  };
  await writeFile(restoreReceipt, JSON.stringify({ ...independentResticReceipt, snapshotId: 'f'.repeat(64) }), { mode: 0o600 });
  await assert.rejects(control.recordRestore(runReceipt.runId, restoreReceipt));
  await writeFile(
    restoreReceipt,
    JSON.stringify({
      format: 'codexia-restore-receipt/v1',
      checksumManifestSha256: resticProof.dumpSha256,
      databaseLogicalSha256: resticProof.databaseFingerprint,
      readyImageDigest: `sha256:${'b'.repeat(64)}`,
      directSchemaDiffVerified: true,
    }),
  );
  await assert.rejects(control.recordRestore(runReceipt.runId, restoreReceipt));
  assert.deepEqual((await (await get('/recovery')).json()).missingConditions, ['independent_restore_drill_for_latest_backup']);
  await writeFile(restoreReceipt, JSON.stringify(independentResticReceipt));
  await control.recordRestore(runReceipt.runId, restoreReceipt);
  const partial = await (await get('/recovery')).json();
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.missingConditions, ['candidate_api_readiness']);
  const readinessReceipt = {
    ...independentResticReceipt,
    readyImageDigest: `sha256:${'e'.repeat(64)}`,
    directSchemaDiffVerified: true,
  };
  await writeFile(restoreReceipt, JSON.stringify(readinessReceipt));
  await assert.rejects(control.recordRestore(runReceipt.runId, restoreReceipt));
  const validReceipt = { ...readinessReceipt, readyImageDigest: `sha256:${'b'.repeat(64)}` };
  await writeFile(restoreReceipt, JSON.stringify({ ...validReceipt, databaseLogicalSha256: 'not-a-digest' }));
  await assert.rejects(control.recordRestore(runReceipt.runId, restoreReceipt), { name: 'ZodError' });
  await writeFile(restoreReceipt, JSON.stringify(validReceipt));
  await control.recordRestore(runReceipt.runId, restoreReceipt);
  await control.recordRestore(runReceipt.runId, restoreReceipt);
  const restoreRows = await workerPool.query('SELECT api_ready FROM codexia_backup.restore_drills WHERE run_id = $1 ORDER BY api_ready', [
    runReceipt.runId,
  ]);
  assert.deepEqual(restoreRows.rows, [{ api_ready: false }, { api_ready: true }]);
  assert.equal((await (await get('/recovery')).json()).status, 'DRILL_PASSED');

  await fixture.expireOwnerFreshProof();
  assert.equal((await get('/config')).status, 200);
  assert.equal((await put(draft, '"4"')).status, 403);
  assert.equal((await post('disable', { revision: 2, confirmed: true })).status, 403);
  assert.equal((await post('activate', activation, activationRequest)).status, 403);
  assert.equal(
    (
      await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { ...writeHeaders, 'idempotency-key': randomUUID() },
        body: JSON.stringify(runBody),
      })
    ).status,
    403,
  );

  const selectedRun = randomUUID();
  const unknownRun = randomUUID();
  const queuedOperation = randomUUID();
  await control.deployStart(selectedRun, sourceSha, sourceDigest, candidateSha, candidateDigest);
  await admin.query(
    `INSERT INTO codexia_backup.runs (id, request_id, kind, maintenance_window_id, state)
     VALUES ($1, $1::uuid::text, 'manual', 'fixture-window', 'UNKNOWN')`,
    [unknownRun],
  );
  await admin.query("INSERT INTO codexia_backup.operations (id, request_id, kind, revision) VALUES ($1, $1::uuid::text, 'probe', 2)", [
    queuedOperation,
  ]);
  const restoreEvidence = join(restoreDirectory, 'restore-evidence.json');
  const restoreEvidenceBytes = JSON.stringify({
    format: 'codexia-restore-evidence/v2',
    operationId: 'restore-fixture',
    runId: selectedRun,
    repositoryId: 'd'.repeat(64),
    snapshotId: 'e'.repeat(64),
    dumpSha256: manifestSha,
    databaseFingerprint: 'a'.repeat(64),
  });
  await writeFile(restoreEvidence, restoreEvidenceBytes, { mode: 0o600 });
  const restoreEvidenceSha = createHash('sha256').update(restoreEvidenceBytes).digest('hex');
  const executorFenceSha = 'f'.repeat(64);
  await assert.rejects(control.reconcileRestoredJournal(restoreEvidence, '0'.repeat(64), executorFenceSha));
  await control.reconcileRestoredJournal(restoreEvidence, restoreEvidenceSha, executorFenceSha);
  const readRun = async (id: string) =>
    (await workerPool.query('SELECT state, reason_code, manifest_sha256 FROM codexia_backup.runs WHERE id = $1', [id])).rows[0];
  assert.deepEqual(await readRun(selectedRun), { state: 'REMOTE_VERIFIED', reason_code: null, manifest_sha256: manifestSha });
  assert.deepEqual(await readRun(unknownRun), { state: 'UNKNOWN', reason_code: 'restored_outcome_unknown', manifest_sha256: null });
  const operation = await workerPool.query('SELECT state FROM codexia_backup.operations WHERE id = $1', [queuedOperation]);
  assert.equal(operation.rows[0].state, 'BLOCKED');
  const newProbe = randomUUID();
  await admin.query("INSERT INTO codexia_backup.operations (id, request_id, kind, revision) VALUES ($1, $1::uuid::text, 'probe', 3)", [
    newProbe,
  ]);
  await control.reconcileRestoredJournal(restoreEvidence, restoreEvidenceSha, executorFenceSha);
  assert.equal(await worker.processNext(), false);
  assert.equal((await workerPool.query('SELECT state FROM codexia_backup.operations WHERE id = $1', [newProbe])).rows[0].state, 'QUEUED');
  await control.manualFail(unknownRun, 'operator_reconciled');
  assert.deepEqual(await readRun(unknownRun), { state: 'UNKNOWN', reason_code: 'restored_outcome_unknown', manifest_sha256: null });
  const dispositionPath = join(restoreDirectory, 'run-disposition.json');
  const disposition = JSON.stringify({
    format: 'codexia-backup-run-disposition/v1',
    backupId: unknownRun,
    executorFenceSha256: executorFenceSha,
    conclusion: 'no_verified_transfer',
  });
  await writeFile(dispositionPath, disposition, { mode: 0o600 });
  const dispositionSha = createHash('sha256').update(disposition).digest('hex');
  await assert.rejects(control.reconcileRestoredAbsence(dispositionPath, '0'.repeat(64)));
  await control.reconcileRestoredAbsence(dispositionPath, dispositionSha);
  await control.reconcileRestoredAbsence(dispositionPath, dispositionSha);
  assert.deepEqual(await readRun(unknownRun), { state: 'FAILED', reason_code: 'restored_no_verified_transfer', manifest_sha256: null });
  assert.equal(await worker.processNext(), true);

  // #2508: Drive cannot be newly set up or changed through the API, including a previously stored Drive draft.
  const disabled = 'BACKUP_GOOGLE_DRIVE_SETUP_DISABLED';
  const driveRevision = (await api.config()).revision;
  // Authorization and activation require fresh Owner proof; the initial session is no longer fresh here.
  const freshHeaders = { ...writeHeaders, cookie: await fixture.createFreshOwnerSession() };
  const driveDraft = await put(
    {
      provider: 'google-drive',
      prefix: 'codexia',
      credentialMode: 'google-device',
      googleFlowId: randomUUID(),
      offVmPolicy: 'secondary',
      resticPassword: draft.resticPassword,
      resticPasswordStoredExternally: true,
    },
    `"${driveRevision}"`,
    freshHeaders,
  );
  assert.equal(driveDraft.status, 409);
  assert.equal((await driveDraft.json()).code, disabled);
  const authorization = await fetch(`${base}/google/device`, {
    method: 'POST',
    headers: freshHeaders,
    body: JSON.stringify({ revision: driveRevision }),
  });
  assert.equal(authorization.status, 409);
  assert.equal((await authorization.json()).code, disabled);
  const destination = {
    provider: 'google-drive',
    prefix: 'codexia',
    folderId: 'fixtureFolderId123',
    folderName: `codexia-${randomUUID()}`,
    credentialMode: 'google-device',
    offVmPolicy: 'secondary',
    schedule: 'disabled',
  } as const;
  await api.saveDraft(
    driveRevision,
    destination,
    async () => {},
    sealBackupCredential(keys.publicKey, { resticPassword: draft.resticPassword }, backupCredentialBinding(destination)),
  );
  const driveConfig = await api.config();
  const driveActivation = await fetch(`${base}/config/activate`, {
    method: 'POST',
    headers: { ...freshHeaders, 'idempotency-key': randomUUID() },
    body: JSON.stringify({ revision: driveConfig.revision, probeId: randomUUID(), confirmed: true }),
  });
  assert.equal(driveActivation.status, 409);
  assert.equal((await driveActivation.json()).code, disabled);

  // A queued activation from the previous release must not enable a new Drive destination either.
  const oldDriveProbe = randomUUID();
  const oldDriveActivation = randomUUID();
  await admin.query(
    "INSERT INTO codexia_backup.operations (id, request_id, kind, revision, state) VALUES ($1, $1::uuid::text, 'probe', $2, 'PASSED')",
    [oldDriveProbe, driveConfig.revision],
  );
  await admin.query(
    "INSERT INTO codexia_backup.operations (id, request_id, kind, revision, probe_id) VALUES ($1, $1::uuid::text, 'activate', $2, $3)",
    [oldDriveActivation, driveConfig.revision, oldDriveProbe],
  );
  assert.equal(await worker.processNext(), true);
  const oldOperation = await workerPool.query('SELECT state, reason_code FROM codexia_backup.operations WHERE id = $1', [
    oldDriveActivation,
  ]);
  assert.deepEqual(oldOperation.rows[0], { state: 'BLOCKED', reason_code: 'google_drive_setup_disabled' });
  assert.deepEqual((await api.config()).active, driveConfig.active);
});

test('a manual backup that misses its window is blocked, a pre-admission runner failure is failed and an admitted interruption stays unknown', async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'Set CODEXIA_AUTH_TEST_DATABASE_URL to a disposable PostgreSQL auth database');
  assertDisposableAuthFixtureDatabaseUrl(databaseUrl);
  const admin = new Pool({ connectionString: databaseUrl });
  const api = new Pool({ connectionString: databaseUrl, options: '-c role=codexia_backup_api' });
  const worker = new Pool({ connectionString: databaseUrl, options: '-c role=codexia_backup_executor' });
  const server = Fastify({ schemaController: httpContractSchemaController });
  for (const schema of httpContract.schemas) server.addSchema(schema);
  t.after(async () => {
    await server.close();
    await Promise.all([api.end(), worker.end()]);
    await admin.query('DROP SCHEMA IF EXISTS codexia_backup CASCADE');
    await admin.end();
  });
  await convergeBackupSchema(databaseUrl);
  const scope = {
    provider: 's3-compatible',
    endpoint: 'https://backups.fixture.test',
    region: 'us-east-1',
    bucket: 'codexia-fixture',
    prefix: 'manual/backup',
  } as const;
  const policy: BackupPolicy = {
    destinations: [{ ...scope, credentialModes: ['operator-role'] }],
    maintenanceWindows: [{ id: 'brief-window', timeZone: 'UTC', daysOfWeek: [1], start: '00:00', durationMinutes: 1 }],
  };
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const resticRoot = await mkdtemp(join(tmpdir(), 'codexia-manual-run-'));
  t.after(() => rm(resticRoot, { recursive: true, force: true }));
  const destination = {
    ...scope,
    addressing: 'path-style',
    credentialMode: 'operator-role',
    offVmPolicy: 'required',
    schedule: 'disabled',
  } as const;
  const envelope = sealBackupCredential(keys.publicKey, { resticPassword: 'R'.repeat(43) }, backupCredentialBinding(destination));
  await new BackupConsoleStore(api).saveDraft(0, destination, async () => {}, envelope);
  await admin.query("UPDATE codexia_backup.state SET active_revision = 1, active_health = 'ready'");
  const ownerAuth: Parameters<typeof registerBackupConsole>[1] = {
    checkOwnerSession: async () => ({ status: 200, ownerId: 'fixture-owner' }),
    toHeaders: () => new Headers(),
  };
  registerBackupConsole(server, ownerAuth, { store: new BackupConsoleStore(api), policy }, () => false);
  const control = new BackupConsoleControl({
    pool: worker,
    policy,
    backupScript: '/unused',
  });
  let outcome: 'preflight' | 'admitted' | 'closed' = 'preflight';
  const executor = new BackupConsoleExecutor({
    pool: worker,
    policy,
    privateKeys: new Map([[backupCredentialKeyId(keys.publicKey), keys.privateKey]]),
    resticConfigDirectory: join(resticRoot, 'restic'),
    operatorCredential: { origin: scope.endpoint, credential: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } },
    async run(runId) {
      if (outcome === 'preflight') throw new Error('Fixture failed before any admission');
      await control.manualStart(runId, 'a'.repeat(40), `sha256:${'b'.repeat(64)}`);
      throw new Error('Fixture lost the runner after admission');
    },
    probe: async () => {
      throw new Error('Unexpected probe during manual backup');
    },
  });
  assert.equal(await executor.processNext(), false);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-30T00:00:59Z') });
  const path = '/api/console/backups';
  for (const current of ['preflight', 'admitted', 'closed'] as const) {
    outcome = current;
    const requestId = randomUUID();
    const submitted = await server.inject({
      method: 'POST',
      url: `${path}/runs`,
      headers: { 'content-type': 'application/json', 'x-codexia-csrf': '1', 'idempotency-key': requestId },
      payload: { maintenanceWindowId: 'brief-window', confirmed: true },
    });
    assert.equal(submitted.statusCode, 202, submitted.body);
    if (current === 'closed') t.mock.timers.tick(1_000);
    assert.equal(await executor.processNext(), true);
    const status = await server.inject(`${path}/status?${new URLSearchParams({ requestId })}`);
    assert.equal(status.statusCode, 200);
    const { run } = status.json();
    assert.equal(run.runId, submitted.json().runId);
    assert.deepEqual(
      [run.status, run.phase, run.reasonCode],
      {
        preflight: ['FAILED', 'failed', 'runner_not_started'],
        admitted: ['UNKNOWN', 'recovery_required', 'runner_interrupted'],
        closed: ['BLOCKED', 'blocked', 'maintenance_window_closed'],
      }[current],
    );
  }
  // Routes that may open outbound SSH connections are bounded per client.
  const observe = () =>
    server.inject({
      method: 'POST',
      url: `${path}/config/sftp/host-key`,
      headers: { 'content-type': 'application/json', 'x-codexia-csrf': '1' },
      payload: { host: 'backups.fixture.test', port: 22 },
    });
  for (let attempt = 0; attempt < 20; attempt++) assert.equal((await observe()).statusCode, 422);
  const limited = await observe();
  assert.deepEqual([limited.statusCode, limited.json().code], [429, 'BACKUP_RATE_LIMITED']);
  // rclone adds what it detected to an installed SFTP configuration, and the next install has to accept it.
  const sftp = {
    provider: 'sftp',
    host: 'backups.fixture.test',
    port: 22,
    username: 'codexia',
    prefix: scope.prefix,
    hostKey: `ssh-ed25519 ${Buffer.concat([Buffer.from('\0\0\0\vssh-ed25519\0\0\0 '), Buffer.alloc(32, 1)]).toString('base64')}`,
    credentialMode: 'sealed-sftp-key',
    offVmPolicy: 'required',
    schedule: 'disabled',
  } as const;
  const sftpEnvelope = sealBackupCredential(
    keys.publicKey,
    {
      resticPassword: 'R'.repeat(43),
      sftpPrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n',
      sftpKeyPassphrase: 'fixture',
    },
    backupCredentialBinding(sftp),
  );
  // rclone obscure uses unpadded URL-safe base64, including '-' and '_'.
  const rcloneDirectory = join(resticRoot, '.local', 'bin');
  await mkdir(rcloneDirectory, { recursive: true });
  const obscured = '-_AAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  await writeFile(
    join(rcloneDirectory, 'rclone'),
    `#!/bin/sh\nset -eu\ntest "$#" -eq 2\ntest "$1" = obscure\ntest "$2" = -\ncat >/dev/null\nprintf '%s\\n' '${obscured}'\n`,
    { mode: 0o700 },
  );
  const previousHome = process.env.HOME;
  process.env.HOME = resticRoot;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const store = new BackupConsoleStore(api);
  await store.saveDraft(1, sftp, async () => {}, sftpEnvelope);
  const sftpExecutor = new BackupConsoleExecutor({
    pool: worker,
    policy: { ...policy, ownerManagedDestinations: true },
    privateKeys: new Map([[backupCredentialKeyId(keys.publicKey), keys.privateKey]]),
    resticConfigDirectory: join(resticRoot, 'restic'),
    async run() {},
    async probe() {
      const config = join(resticRoot, 'restic', '2', 'rclone.conf');
      assert.ok((await readFile(config, 'utf8')).includes(`key_file_pass = ${obscured}\n`));
      await appendFile(config, 'shell_type = unix\nmd5sum_command = md5sum\n\n');
      return { state: 'PASSED', reason: null };
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const probe = await store.enqueue('probe', randomUUID(), 2);
    await sftpExecutor.processNext();
    const recorded = await store.probe(probe.id);
    assert.deepEqual([recorded.status, recorded.reasonCode], ['PASSED', null]);
  }
});
