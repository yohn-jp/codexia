import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { DriveError, type DriveErrorKind } from './drive-sync/drive-client.js';
import { probeConditionalUpdate } from './drive-sync/google/cas-probe.js';
import { type GoogleDriveCredential, GoogleDriveCredentialVault } from './drive-sync/google/credential-vault.js';
import { GoogleDriveClient } from './drive-sync/google/drive-api.js';
import { GoogleHttp } from './drive-sync/google/http.js';
import { createGoogleDriveProvider } from './drive-sync/google/index.js';
import { GoogleDriveProvider } from './drive-sync/google/provider.js';
import { GoogleDriveTokenSource } from './drive-sync/google/token-source.js';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const kind = (expected: DriveErrorKind) => (error: unknown) => error instanceof DriveError && error.kind === expected;
const accessToken = async (forceRefresh: boolean) => (forceRefresh ? 'token-refreshed' : 'token-current');

function client(fetchImpl: typeof fetch, delays: number[] = [], maxContentBytes?: number) {
  const http = new GoogleHttp({
    fetchImpl,
    random: () => 1,
    sleep: async milliseconds => {
      delays.push(milliseconds);
    },
  });
  return new GoogleDriveClient(http, accessToken, maxContentBytes);
}

test('reads retry rate limits and server errors with Retry-After and backoff', async () => {
  const responses = [
    json({}, 429, { 'retry-after': '7' }),
    json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, 403),
    json({}, 503),
    json({ startPageToken: '12' }),
  ];
  const delays: number[] = [];
  const api = client(async () => responses.shift() as Response, delays);
  assert.equal(await api.getStartPageToken(), '12');
  assert.deepEqual(delays, [7_000, 2_000, 4_000]);
});

test('a wait longer than the limit is returned to the caller', async () => {
  const delays: number[] = [];
  const api = client(async () => json({}, 429, { 'retry-after': '3600' }), delays);
  await assert.rejects(api.getStartPageToken(), error => kind('rate_limited')(error) && (error as DriveError).retryAfterSeconds === 3600);
  assert.deepEqual(delays, []);
});

test('a write whose outcome is unknown is not sent again', async () => {
  for (const failure of [async () => json({}, 500), async () => Promise.reject(new TypeError('socket closed'))]) {
    let calls = 0;
    const api = client(async () => {
      calls += 1;
      return failure();
    });
    await assert.rejects(api.updateMarkdownFile('file-1', 'x', '"v1"'), kind('ambiguous'));
    assert.equal(calls, 1);
  }
});

test('permission failures are not retried and a validator is sent only when Drive offers one', async () => {
  let calls = 0;
  const conditions: (string | null)[] = [];
  const api = client(async (_url, init) => {
    calls += 1;
    if (init?.method === 'PATCH') conditions.push(new Headers(init.headers).get('if-match'));
    return json({ error: { errors: [{ reason: 'insufficientFilePermissions' }] } }, calls === 1 ? 403 : 412);
  });
  const refused = { updated: false, reason: 'precondition_failed' };
  await assert.rejects(api.getFile('file-1'), kind('forbidden'));
  assert.deepEqual(await api.updateMarkdownFile('file-1', 'x', '"v1"'), refused);
  assert.equal(calls, 2);
  assert.deepEqual(await api.updateMarkdownFile('file-1', 'x', undefined), refused);
  assert.deepEqual(await api.updateMarkdownFile('file-1', 'x', '*'), refused);
  assert.deepEqual(conditions, ['"v1"', null, null]);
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

test('a missing file is absent and a read is consistent with its metadata', async () => {
  const missing = client(async () => json({}, 404));
  assert.equal(await missing.getFile('file-1'), undefined);
  let reads = 0;
  const api = client(async url => {
    if (String(url).includes('alt=media')) return new Response(`body-${++reads}`);
    return json({ id: 'file-1', version: '2', md5Checksum: createHash('md5').update('body-2').digest('hex') }, 200, { etag: '"v2"' });
  });
  const read = await api.readFile('file-1');
  assert.equal(Buffer.from(read.bytes).toString(), 'body-2');
  assert.equal(read.file.validator, '"v2"');
});

test('downloads stop at the size limit and change pages keep their continuation', async () => {
  const api = client(
    async url =>
      String(url).includes('alt=media')
        ? new Response('123456')
        : json({
            newStartPageToken: '30',
            changes: [
              { changeType: 'file', fileId: 'file-1', removed: true },
              { changeType: 'drive', fileId: 'drive-1' },
            ],
          }),
    [],
    4,
  );
  await assert.rejects(api.readFile('file-1'), kind('unavailable'));
  assert.deepEqual(await api.listChanges('29'), { changes: [{ fileId: 'file-1', removed: true }], newStartPageToken: '30' });
});

test('watching changes sends the channel secret and validates the channel', async () => {
  const api = client(async (url, init) => {
    assert.equal(new URL(String(url)).searchParams.get('pageToken'), '5');
    assert.deepEqual(JSON.parse(String(init?.body)), { id: 'channel-1', type: 'web_hook', address: 'https://x.test/hook', token: 's' });
    return json({ id: 'channel-1', resourceId: 'resource-1', expiration: '1000' });
  });
  assert.deepEqual(await api.watchChanges({ pageToken: '5', channelId: 'channel-1', token: 's', address: 'https://x.test/hook' }), {
    channelId: 'channel-1',
    resourceId: 'resource-1',
    expiresAt: '1970-01-01T00:00:01.000Z',
  });
});

/** A single in-memory file whose conditional update behaviour is selectable. */
function probeDrive(behaviour: 'enforced' | 'ignored' | 'no_etag') {
  let content = '';
  let version = 0;
  let trashed = false;
  const state = () =>
    json(
      { id: 'probe-1', name: 'probe.md', mimeType: 'text/markdown', md5Checksum: createHash('md5').update(content).digest('hex') },
      200,
      behaviour === 'no_etag' ? {} : { etag: `"${version}"` },
    );
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    if (target.pathname.endsWith('/generateIds')) return json({ ids: ['probe-1'] });
    if (target.searchParams.get('alt') === 'media') return new Response(content);
    if (target.searchParams.get('uploadType') === 'multipart') {
      content = String(init?.body).split('charset=UTF-8\r\n\r\n')[2]?.split('\r\n--')[0] ?? '';
      return state();
    }
    if (target.searchParams.get('uploadType') === 'media') {
      if (behaviour === 'enforced' && new Headers(init?.headers).get('if-match') !== `"${version}"`) return json({}, 412);
      content = String(init?.body);
      version += 1;
      return state();
    }
    if (init?.method === 'PATCH') trashed = true;
    return state();
  };
  return { api: client(fetchImpl), trashed: () => trashed };
}

test('existing files may be overwritten only when a stale validator is rejected', async () => {
  for (const [behaviour, expected] of [
    ['enforced', 'enforced'],
    ['ignored', 'unenforced'],
    ['no_etag', 'unenforced'],
  ] as const) {
    const drive = probeDrive(behaviour);
    assert.equal(await probeConditionalUpdate(drive.api, 'folder-1'), expected);
    assert.equal(drive.trashed(), true);
  }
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
