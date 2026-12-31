import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { probeConditionalUpdate } from './drive-sync/google/cas-probe.js';
import { type GoogleDriveCredential, GoogleDriveCredentialVault } from './drive-sync/google/credential-vault.js';
import { GoogleDriveApi } from './drive-sync/google/drive-api.js';
import { GoogleDriveError, type GoogleDriveErrorKind } from './drive-sync/google/errors.js';
import { GoogleHttp } from './drive-sync/google/http.js';
import { GoogleDriveTokenSource } from './drive-sync/google/token-source.js';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const kind = (expected: GoogleDriveErrorKind) => (error: unknown) => error instanceof GoogleDriveError && error.kind === expected;
const accessToken = async (forceRefresh: boolean) => (forceRefresh ? 'token-refreshed' : 'token-current');

function client(fetchImpl: typeof fetch, delays: number[] = [], maxContentBytes?: number) {
  const http = new GoogleHttp({
    fetchImpl,
    random: () => 1,
    sleep: async milliseconds => {
      delays.push(milliseconds);
    },
  });
  return new GoogleDriveApi(http, accessToken, maxContentBytes);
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
  await assert.rejects(
    api.getStartPageToken(),
    error => kind('rate_limited')(error) && (error as GoogleDriveError).retryAfterMs === 3_600_000,
  );
  assert.deepEqual(delays, []);
});

test('a write whose outcome is unknown is not sent again', async () => {
  for (const failure of [async () => json({}, 500), async () => Promise.reject(new TypeError('socket closed'))]) {
    let calls = 0;
    const api = client(async () => {
      calls += 1;
      return failure();
    });
    await assert.rejects(api.updateContent('file-1', Buffer.from('x'), '"v1"'), kind('ambiguous'));
    assert.equal(calls, 1);
  }
});

test('permission and stale validator failures are not retried', async () => {
  let calls = 0;
  const api = client(async () => {
    calls += 1;
    return json({ error: { errors: [{ reason: 'insufficientFilePermissions' }] } }, calls === 1 ? 403 : 412);
  });
  await assert.rejects(api.getFile('file-1'), kind('permission'));
  await assert.rejects(api.updateContent('file-1', Buffer.from('x'), '"v1"'), kind('precondition'));
  assert.equal(calls, 2);
  await assert.rejects(api.updateContent('file-1', Buffer.from('x'), '*'), kind('invalid'));
  assert.equal(calls, 2);
});

test('an expired access token is refreshed once', async () => {
  const sent: string[] = [];
  const api = client(async (_url, init) => {
    sent.push(new Headers(init?.headers).get('authorization') ?? '');
    return json({}, 401);
  });
  await assert.rejects(api.getFile('file-1'), kind('authorization'));
  assert.deepEqual(sent, ['Bearer token-current', 'Bearer token-refreshed']);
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
  await assert.rejects(api.downloadContent('file-1'), kind('invalid'));
  assert.deepEqual(await api.listChanges('29'), { changes: [{ fileId: 'file-1', removed: true }], newStartPageToken: '30' });
});

test('watching changes sends the channel secret and validates the channel', async () => {
  const api = client(async (url, init) => {
    assert.equal(new URL(String(url)).searchParams.get('pageToken'), '5');
    assert.deepEqual(JSON.parse(String(init?.body)), { id: 'channel-1', type: 'web_hook', address: 'https://x.test/hook', token: 's' });
    return json({ id: 'channel-1', resourceId: 'resource-1', expiration: '1000' });
  });
  assert.deepEqual(await api.watchChanges({ pageToken: '5', channelId: 'channel-1', channelToken: 's', address: 'https://x.test/hook' }), {
    channelId: 'channel-1',
    resourceId: 'resource-1',
    expiration: 1000,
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
    if (target.searchParams.get('uploadType') === 'multipart') {
      content = String(init?.body).split('charset=UTF-8\r\n\r\n')[2]?.split('\r\n--')[0] ?? '';
      return state();
    }
    if (target.searchParams.get('uploadType') === 'media') {
      if (behaviour === 'enforced' && new Headers(init?.headers).get('if-match') !== `"${version}"`) return json({}, 412);
      content = Buffer.from(init?.body as Uint8Array).toString();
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
    ['enforced', { state: 'enforced' }],
    ['ignored', { state: 'unsupported', reason: 'stale_update_accepted' }],
    ['no_etag', { state: 'unsupported', reason: 'no_validator' }],
  ] as const) {
    const drive = probeDrive(behaviour);
    assert.deepEqual(await probeConditionalUpdate(drive.api), expected);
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

test('a sealed credential opens only with its key and binding', () => {
  const vault = new GoogleDriveCredentialVault(randomBytes(32));
  const sealed = vault.seal(credential, 'connection-1');
  assert.equal(JSON.stringify(sealed).includes('token-fixture'), false);
  assert.deepEqual(vault.open(sealed, 'connection-1'), credential);
  assert.throws(() => vault.open(sealed, 'connection-2'));
  assert.throws(() => new GoogleDriveCredentialVault(randomBytes(32)).open(sealed, 'connection-1'));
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
  await assert.rejects(source.accessToken(true), kind('authorization'));
});
