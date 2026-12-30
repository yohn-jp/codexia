import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleDevicePendingError, GoogleDriveDeviceFlow, googleDriveFileScope, ownerDeviceBinding } from './backup-google-device-flow.js';

const clientId = 'fixture-google-client.apps.googleusercontent.com';
const clientSecret = 'fixture-google-client-secret';
const owner = ownerDeviceBinding('__Host-codexia.session_token=fixture-owner-session');
const otherOwner = ownerDeviceBinding('__Host-codexia.session_token=other-owner-session');
const folderName = 'codexia-01234567-89ab-cdef-0123-456789abcdef';
const folderId = 'aBcdEF_ghIJklMNopQRsTU';

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('Google device flow normalizes verification_url, scopes access, and consumes refresh credentials once', async () => {
  let now = Date.parse('2026-12-30T00:00:00Z');
  let tokenCalls = 0;
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async (url, init) => {
      if (new URL(String(url)).pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'ABCD-EFGH',
          verification_url: 'https://www.google.com/device',
          expires_in: 900,
          interval: 5,
        });
      }
      if (new URL(String(url)).pathname === '/token') {
        tokenCalls += 1;
        return response({
          access_token: 'google-access-token-fixture',
          refresh_token: 'google-refresh-token-fixture',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: googleDriveFileScope,
        });
      }
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer google-access-token-fixture');
      assert.equal(JSON.parse(String(init?.body)).name, folderName);
      return response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' });
    },
    () => now,
  );
  const started = await flow.start(owner, 4, { folderName });
  assert.equal(started.verificationUrl, 'https://www.google.com/device');
  assert.equal(started.userCode, 'ABCD-EFGH');
  assert.equal(JSON.stringify(started).includes('private-device-code'), false);
  assert.deepEqual(await flow.poll(owner, 4, started.flowId), { state: 'pending', retryAfterSeconds: 5 });
  assert.equal(tokenCalls, 0);
  assert.deepEqual(await flow.poll(otherOwner, 4, started.flowId).catch(error => ({ state: error.message })), {
    state: 'Google Drive authorization was not found',
  });
  now += 5_000;
  assert.deepEqual(await flow.poll(owner, 4, started.flowId), { state: 'authorized' });
  const credential = flow.consume(owner, 4, started.flowId);
  assert.deepEqual(credential, {
    clientId,
    clientSecret,
    accessToken: 'google-access-token-fixture',
    refreshToken: 'google-refresh-token-fixture',
    expiry: '2026-12-30T01:00:05.000Z',
    folderId,
    folderName,
  });
  assert.throws(() => flow.consume(owner, 4, started.flowId));
  assert.equal(tokenCalls, 1);
});

test('Google device flow enforces server-side polling interval and slow_down backoff', async () => {
  let now = 0;
  const tokenResponses = [response({ error: 'slow_down' }, 400), response({ error: 'authorization_pending' }, 400)];
  let tokenCalls = 0;
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async url => {
      if (new URL(String(url)).pathname === '/device/code')
        return response({
          device_code: 'private-device-code',
          user_code: 'JKLM-NOPQ',
          verification_url: 'https://www.google.com/device',
          expires_in: 900,
          interval: 1,
        });
      tokenCalls += 1;
      return tokenResponses.shift() ?? response({ error: 'expired_token' }, 400);
    },
    () => now,
  );
  const started = await flow.start(owner, 9, { folderName });
  now += 5_000;
  assert.deepEqual(await flow.poll(owner, 9, started.flowId), { state: 'pending', retryAfterSeconds: 10 });
  assert.deepEqual(await flow.poll(owner, 9, started.flowId), { state: 'pending', retryAfterSeconds: 10 });
  assert.equal(tokenCalls, 1);
  now += 10_000;
  assert.deepEqual(await flow.poll(owner, 9, started.flowId), { state: 'pending', retryAfterSeconds: 10 });
  assert.equal(tokenCalls, 2);
});

test('Google device flow rejects a non-Google verification URL and binds the flow to its revision', async () => {
  const flow = new GoogleDriveDeviceFlow(clientId, clientSecret, async () =>
    response({
      device_code: 'private-device-code',
      user_code: 'RSTU-VWXY',
      verification_url: 'https://attacker.example/device',
      expires_in: 900,
    }),
  );
  await assert.rejects(flow.start(owner, 0, { folderName }));

  const valid = new GoogleDriveDeviceFlow(clientId, clientSecret, async url =>
    new URL(String(url)).pathname === '/device/code'
      ? response({
          device_code: 'private-device-code',
          user_code: 'RSTU-VWXY',
          verification_url: 'https://www.google.com/device',
          expires_in: 900,
        })
      : response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' }),
  );
  const started = await valid.start(owner, 4, { folderName });
  await assert.rejects(valid.poll(owner, 5, started.flowId));
  assert.throws(() => valid.cancel(otherOwner, 4, started.flowId));
});

test('Google device flow fails closed when Google grants a scope other than drive.file', async () => {
  let now = 0;
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async (url, init) =>
      new URL(String(url)).pathname === '/device/code'
        ? response({
            device_code: 'private-device-code',
            user_code: 'ZABC-DEFG',
            verification_url: 'https://www.google.com/device',
            expires_in: 900,
          })
        : response({
            access_token: 'google-access-token-fixture',
            refresh_token: 'google-refresh-token-fixture',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: `${googleDriveFileScope} https://www.googleapis.com/auth/drive`,
          }),
    () => now,
  );
  const started = await flow.start(owner, 2, { folderName });
  now = 5_000;
  assert.deepEqual(await flow.poll(owner, 2, started.flowId), { state: 'denied' });
  assert.throws(() => flow.consume(owner, 2, started.flowId));
});

test('Google Drive reauthorization verifies the existing folder ID and never creates a replacement', async () => {
  let now = 0;
  let createCalls = 0;
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async (url, init) => {
      const target = new URL(String(url));
      if (target.pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'HJKL-MNPQ',
          verification_url: 'https://www.google.com/device',
          expires_in: 900,
        });
      }
      if (target.pathname === '/token') {
        return response({
          access_token: 'google-access-token-fixture',
          refresh_token: 'google-refresh-token-fixture',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: googleDriveFileScope,
        });
      }
      assert.equal(target.pathname, `/drive/v3/files/${folderId}`);
      assert.equal(init?.method, undefined);
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer google-access-token-fixture');
      createCalls += 1;
      return response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' });
    },
    () => now,
  );
  const started = await flow.start(owner, 3, { folderName, folderId });
  now = 5_000;
  assert.deepEqual(await flow.poll(owner, 3, started.flowId), { state: 'authorized' });
  assert.equal(flow.consume(owner, 3, started.flowId).folderId, folderId);
  assert.equal(createCalls, 1);
});

test('Google Drive folder errors are reported as failed connection instead of an OAuth denial', async () => {
  let now = 0;
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async url => {
      if (new URL(String(url)).pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'PQRS-TUVW',
          verification_url: 'https://www.google.com/device',
          expires_in: 900,
        });
      }
      if (new URL(String(url)).pathname === '/token') {
        return response({
          access_token: 'google-access-token-fixture',
          refresh_token: 'google-refresh-token-fixture',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: googleDriveFileScope,
        });
      }
      return response({ error: 'drive unavailable' }, 503);
    },
    () => now,
  );
  const started = await flow.start(owner, 6, { folderName });
  now = 5_000;
  assert.deepEqual(await flow.poll(owner, 6, started.flowId), { state: 'failed' });
  assert.throws(() => flow.consume(owner, 6, started.flowId));
});

test('Google device flow serializes polls and cancellation invalidates an in-flight token response', async () => {
  let now = 0;
  let tokenCalls = 0;
  let folderCalls = 0;
  let enterToken!: () => void;
  let resolveToken!: (value: Response) => void;
  const tokenEntered = new Promise<void>(resolve => {
    enterToken = resolve;
  });
  const tokenWait = new Promise<Response>(resolve => {
    resolveToken = resolve;
  });
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async url => {
      const target = new URL(String(url));
      if (target.pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'UVWX-YZAB',
          verification_url: 'https://www.google.com/device',
          expires_in: 900,
        });
      }
      if (target.pathname === '/token') {
        tokenCalls += 1;
        enterToken();
        return tokenWait;
      }
      folderCalls += 1;
      return response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' });
    },
    () => now,
  );
  const started = await flow.start(owner, 11, { folderName });
  now = 5_000;
  const firstPoll = flow.poll(owner, 11, started.flowId);
  await tokenEntered;
  assert.deepEqual(await flow.poll(owner, 11, started.flowId), { state: 'pending', retryAfterSeconds: 5 });
  assert.equal(tokenCalls, 1);
  flow.cancel(owner, 11, started.flowId);
  resolveToken(
    response({
      access_token: 'google-access-token-fixture',
      refresh_token: 'google-refresh-token-fixture',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: googleDriveFileScope,
    }),
  );
  assert.deepEqual(await firstPoll, { state: 'denied' });
  assert.equal(folderCalls, 0);
  assert.throws(() => flow.consume(owner, 11, started.flowId));
});

test('Google device flow rechecks expiry after token and folder I/O and at consume', async () => {
  let now = 0;
  let resolveFolder!: (value: Response) => void;
  let enterFolder!: () => void;
  const folderEntered = new Promise<void>(resolve => {
    enterFolder = resolve;
  });
  const folderWait = new Promise<Response>(resolve => {
    resolveFolder = resolve;
  });
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async url => {
      const target = new URL(String(url));
      if (target.pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'BCDE-FGHI',
          verification_url: 'https://www.google.com/device',
          expires_in: 30,
        });
      }
      if (target.pathname === '/token') {
        return response({
          access_token: 'google-access-token-fixture',
          refresh_token: 'google-refresh-token-fixture',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: googleDriveFileScope,
        });
      }
      enterFolder();
      return folderWait;
    },
    () => now,
  );
  const started = await flow.start(owner, 12, { folderName });
  now = 5_000;
  const polling = flow.poll(owner, 12, started.flowId);
  await folderEntered;
  now = 30_000;
  resolveFolder(response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' }));
  assert.deepEqual(await polling, { state: 'expired' });
  assert.throws(() => flow.consume(owner, 12, started.flowId));
});

test('Google device flow expires a delayed token response before any Drive folder request', async () => {
  let now = 0;
  let resolveToken!: (value: Response) => void;
  let enterToken!: () => void;
  let folderCalls = 0;
  const tokenEntered = new Promise<void>(resolve => {
    enterToken = resolve;
  });
  const tokenWait = new Promise<Response>(resolve => {
    resolveToken = resolve;
  });
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async url => {
      const target = new URL(String(url));
      if (target.pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'CDEF-GHIJ',
          verification_url: 'https://www.google.com/device',
          expires_in: 30,
        });
      }
      if (target.pathname === '/token') {
        enterToken();
        return tokenWait;
      }
      folderCalls += 1;
      return response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' });
    },
    () => now,
  );
  const started = await flow.start(owner, 14, { folderName });
  now = 5_000;
  const polling = flow.poll(owner, 14, started.flowId);
  await tokenEntered;
  now = 30_000;
  resolveToken(
    response({
      access_token: 'google-access-token-fixture',
      refresh_token: 'google-refresh-token-fixture',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: googleDriveFileScope,
    }),
  );
  assert.deepEqual(await polling, { state: 'expired' });
  assert.equal(folderCalls, 0);
});

test('Google device credentials cannot be consumed after the device flow expires', async () => {
  let now = 0;
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async url => {
      const target = new URL(String(url));
      if (target.pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'DEFG-HIJK',
          verification_url: 'https://www.google.com/device',
          expires_in: 30,
        });
      }
      if (target.pathname === '/token') {
        return response({
          access_token: 'google-access-token-fixture',
          refresh_token: 'google-refresh-token-fixture',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: googleDriveFileScope,
        });
      }
      return response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' });
    },
    () => now,
  );
  const started = await flow.start(owner, 15, { folderName });
  now = 5_000;
  assert.deepEqual(await flow.poll(owner, 15, started.flowId), { state: 'authorized' });
  now = 30_000;
  assert.throws(() => flow.consume(owner, 15, started.flowId));
});

test('Google device flow rejects concurrent starts for the same owner and revision', async () => {
  let releaseDevice!: (value: Response) => void;
  let enterDevice!: () => void;
  let calls = 0;
  const deviceEntered = new Promise<void>(resolve => {
    enterDevice = resolve;
  });
  const deviceWait = new Promise<Response>(resolve => {
    releaseDevice = resolve;
  });
  const flow = new GoogleDriveDeviceFlow(clientId, clientSecret, async url => {
    if (new URL(String(url)).pathname !== '/device/code') throw new Error('unexpected token request');
    calls += 1;
    enterDevice();
    return deviceWait;
  });
  const firstStart = flow.start(owner, 13, { folderName });
  await deviceEntered;
  await assert.rejects(flow.start(owner, 13, { folderName }), GoogleDevicePendingError);
  releaseDevice(
    response({
      device_code: 'private-device-code',
      user_code: 'JKLM-NOPQ',
      verification_url: 'https://www.google.com/device',
      expires_in: 900,
    }),
  );
  assert.equal((await firstStart).intervalSeconds, 5);
  assert.equal(calls, 1);
});

// A configuration edit during the token exchange must not create a remote folder.
test('Google Drive rechecks the configuration before creating a folder', async () => {
  let now = 0;
  let folderCalls = 0;
  const flow = new GoogleDriveDeviceFlow(
    clientId,
    clientSecret,
    async url => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/device/code') {
        return response({
          device_code: 'private-device-code',
          user_code: 'ABCD-EFGH',
          verification_url: 'https://www.google.com/device',
          expires_in: 900,
        });
      }
      if (pathname === '/token') {
        return response({
          access_token: 'google-access-token-fixture',
          refresh_token: 'google-refresh-token-fixture',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: googleDriveFileScope,
        });
      }
      folderCalls += 1;
      return response({ id: folderId, name: folderName, mimeType: 'application/vnd.google-apps.folder' });
    },
    () => now,
  );
  const started = await flow.start(owner, 4, { folderName });
  now = 5_000;
  const stale = new Error();
  await assert.rejects(
    flow.poll(owner, 4, started.flowId, async () => {
      throw stale;
    }),
    error => error === stale,
  );
  assert.equal(folderCalls, 0);
  assert.throws(() => flow.consume(owner, 4, started.flowId));
});
