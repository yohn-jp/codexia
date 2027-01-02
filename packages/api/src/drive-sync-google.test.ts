import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { DriveError, type DriveErrorKind } from './drive-sync/drive-client.js';
import { type GoogleDriveCredential, GoogleDriveCredentialVault } from './drive-sync/google/credential-vault.js';
import { GoogleDriveClient } from './drive-sync/google/drive-api.js';
import { GoogleDriveError } from './drive-sync/google/errors.js';
import { GoogleHttp } from './drive-sync/google/http.js';
import { createGoogleDriveProvider } from './drive-sync/google/index.js';
import { GoogleDriveProvider } from './drive-sync/google/provider.js';
import { GoogleDriveTokenSource } from './drive-sync/google/token-source.js';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const kind = (expected: DriveErrorKind) => (error: unknown) => error instanceof DriveError && error.kind === expected;
const accessToken = async (forceRefresh: boolean) => (forceRefresh ? 'token-refreshed' : 'token-current');

function client(fetchImpl: typeof fetch, delays: number[] = []) {
  const http = new GoogleHttp({
    fetchImpl,
    random: () => 1,
    sleep: async milliseconds => {
      delays.push(milliseconds);
    },
  });
  return new GoogleDriveClient(http, accessToken);
}

test('reads retry rate limits and server errors with Retry-After and backoff', async () => {
  const responses = [
    json({}, 429, { 'retry-after': '7' }),
    json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, 403),
    json({}, 503),
    json({ id: 'file-1' }),
  ];
  const delays: number[] = [];
  const api = client(async () => responses.shift() as Response, delays);
  assert.equal((await api.getFile('file-1'))?.id, 'file-1');
  assert.deepEqual(delays, [7_000, 2_000, 4_000]);
});

test('a wait longer than the limit is returned to the caller', async () => {
  const delays: number[] = [];
  const api = client(async () => json({}, 429, { 'retry-after': '3600' }), delays);
  await assert.rejects(api.getFile('file-1'), error => kind('rate_limited')(error) && (error as DriveError).retryAfterSeconds === 3600);
  assert.deepEqual(delays, []);
});

test('a write whose outcome is unknown is not sent again', async () => {
  for (const failure of [async () => json({}, 500), async () => Promise.reject(new TypeError('socket closed'))]) {
    let calls = 0;
    const api = client(async () => {
      calls += 1;
      return failure();
    });
    await assert.rejects(
      api.createDocument({ name: 'x', parentId: 'folder-1', appProperties: {} }, send => send()),
      kind('ambiguous'),
    );
    assert.equal(calls, 1);
  }
});

test('a disabled Google API is told apart from an ordinary 403 and neither is retried', async () => {
  const cases = [
    { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] }, reason: 'service_disabled' },
    { error: { errors: [{ reason: 'accessNotConfigured' }] }, reason: 'service_disabled' },
    { error: { errors: [{ reason: 'insufficientFilePermissions' }] }, reason: undefined },
  ];
  for (const { error: body, reason } of cases) {
    let calls = 0;
    const api = client(async () => {
      calls += 1;
      return json({ error: body }, 403);
    });
    await assert.rejects(api.getDocument('doc-1'), error => {
      assert.ok(error instanceof GoogleDriveError);
      assert.deepEqual(
        { kind: error.kind, status: error.status, retryable: error.retryable, reason: error.reason },
        { kind: 'forbidden', status: 403, retryable: false, reason },
      );
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('an expired access token is refreshed once', async () => {
  const sent: string[] = [];
  const api = client(async (_url, init) => {
    sent.push(new Headers(init?.headers).get('authorization') ?? '');
    return json({}, 401);
  });
  await assert.rejects(api.getFile('file-1'), kind('unauthorized'));
  assert.deepEqual(sent, ['Bearer token-current', 'Bearer token-refreshed']);
});

test('a missing file is absent', async () => {
  assert.equal(await client(async () => json({}, 404)).getFile('file-1'), undefined);
});

test('a replacement inserts the literal text and keeps only the final paragraph break of the old body', async () => {
  const bodies: unknown[] = [];
  const api = client(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return json({});
  });
  const admit = (send: () => Promise<Response>) => send();
  const text = '\u3000一行目 🌸\n\n# |漢字《かんじ》\n';
  await api.replaceDocumentText('doc-1', { text, endIndex: 8, requiredRevisionId: 'r1' }, admit);
  await api.replaceDocumentText('doc-1', { text: 'x', endIndex: 2, requiredRevisionId: 'r2' }, admit);
  await api.replaceDocumentText('doc-1', { text: '', endIndex: 4, requiredRevisionId: 'r3' }, admit);
  assert.deepEqual(bodies, [
    {
      requests: [{ deleteContentRange: { range: { startIndex: 1, endIndex: 7 } } }, { insertText: { location: { index: 1 }, text } }],
      writeControl: { requiredRevisionId: 'r1' },
    },
    { requests: [{ insertText: { location: { index: 1 }, text: 'x' } }], writeControl: { requiredRevisionId: 'r2' } },
    { requests: [{ deleteContentRange: { range: { startIndex: 1, endIndex: 3 } } }], writeControl: { requiredRevisionId: 'r3' } },
  ]);
});

test('only a single tab of plain text paragraphs has text', async () => {
  const run = (content: string, extra: object = {}) => ({ textRun: { content, ...extra } });
  const sectionBreak = { endIndex: 1, sectionBreak: {} };
  const paragraph = (endIndex: number, elements: object[], extra: object = {}) => ({ endIndex, paragraph: { elements, ...extra } });
  const tab = (content: object[], extra: object = {}) => ({ documentTab: { body: { content }, ...extra } });
  const read = (...tabs: object[]) => client(async () => json({ revisionId: 'r1', tabs })).getDocument('doc-1');

  const plain = [sectionBreak, paragraph(4, [run('🌸\n')]), paragraph(7, [run('a'), run('b\n')])];
  assert.deepEqual(await read(tab(plain)), { revisionId: 'r1', text: '🌸\nab\n', endIndex: 7 });

  const unsupported = [
    [tab(plain), tab(plain)],
    [{ ...tab(plain), childTabs: [tab(plain)] }],
    [tab(plain, { headers: { header: {} } })],
    [tab([...plain, { endIndex: 9, table: {} }])],
    [tab([...plain, { endIndex: 8, sectionBreak: {} }])],
    [tab([sectionBreak, paragraph(3, [run('a\n')], { bullet: {} })])],
    [tab([sectionBreak, paragraph(3, [{ person: {} }, run('\n')])])],
    [tab([sectionBreak, paragraph(3, [run('a\n', { suggestedInsertionIds: ['s'] })])])],
  ];
  for (const tabs of unsupported) assert.equal((await read(...tabs)).text, undefined);
});

const credential: GoogleDriveCredential = {
  clientId: 'client-id-fixture',
  clientSecret: 'client-secret-fixture',
  accessToken: 'access-token-fixture',
  refreshToken: 'refresh-token-fixture',
  expiry: '2026-01-01T00:00:00.000Z',
};

test('a sealed credential opens only with its key', () => {
  const vault = new GoogleDriveCredentialVault(randomBytes(32));
  const sealed = vault.seal(credential);
  assert.equal(JSON.stringify(sealed).includes('token-fixture'), false);
  assert.deepEqual(vault.open(sealed), credential);
  assert.throws(() => new GoogleDriveCredentialVault(randomBytes(32)).open(sealed));
  const secret = 'fixture-authentication-secret-0123456789';
  assert.deepEqual(
    GoogleDriveCredentialVault.fromSecret(secret).open(GoogleDriveCredentialVault.fromSecret(secret).seal(credential)),
    credential,
  );
  assert.equal(createGoogleDriveProvider({ secret }).clientConfigured, false);
  assert.throws(() => createGoogleDriveProvider({ secret: 'short' }));
});

test('authorization creates no folder and returns only a sealed credential', async () => {
  let now = 0;
  const vault = new GoogleDriveCredentialVault(randomBytes(32));
  const paths: string[] = [];
  const provider = new GoogleDriveProvider({
    vault,
    clientId: 'client-id-fixture',
    clientSecret: 'client-secret-fixture',
    now: () => now,
    fetchImpl: async url => {
      const { pathname } = new URL(String(url));
      paths.push(pathname);
      return pathname === '/device/code'
        ? json({ device_code: 'device', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 900 })
        : json({
            access_token: 'access-token-fixture',
            refresh_token: 'refresh-token-fixture',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/drive.file',
          });
    },
  });
  const started = await provider.startAuthorization('owner');
  now = 5_000;
  const poll = await provider.pollAuthorization('owner', started.flowId);
  assert.equal(poll.state, 'authorized');
  assert.ok(poll.state === 'authorized');
  assert.equal(vault.open(poll.credential as never).refreshToken, 'refresh-token-fixture');
  assert.deepEqual(paths, ['/device/code', '/token']);
});

test('concurrent callers share one refresh and the grant is saved', async () => {
  let stored = credential;
  let refreshes = 0;
  const source = new GoogleDriveTokenSource({
    load: async () => stored,
    save: async next => {
      stored = next;
    },
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    fetchImpl: async () => {
      refreshes += 1;
      return json({ access_token: 'access-token-next', token_type: 'Bearer', expires_in: 3600 });
    },
  });
  assert.deepEqual(await Promise.all([source.accessToken(), source.accessToken()]), ['access-token-next', 'access-token-next']);
  assert.equal(await source.accessToken(), 'access-token-next');
  assert.equal(refreshes, 1);
  assert.equal(stored.refreshToken, credential.refreshToken);
  assert.equal(stored.expiry, '2026-06-01T01:00:00.000Z');
});

test('a revoked grant requires reconnecting', async () => {
  const source = new GoogleDriveTokenSource({
    load: async () => credential,
    save: async () => assert.fail('nothing to save'),
    fetchImpl: async () => json({ error: 'invalid_grant' }, 400),
  });
  await assert.rejects(source.accessToken(true), kind('unauthorized'));
});
