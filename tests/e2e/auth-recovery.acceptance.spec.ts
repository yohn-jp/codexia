import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CDPSession, Page, Route } from '@playwright/test';
import { consoleLabels } from '../../app/src/console/labels.js';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { signInLabels } from '../../app/src/sign-in-labels.js';
import { expect, test } from './author-oauth-fixture';
import { libraryHeading } from './author-oauth-server';
import {
  createOAuthWritingFixture,
  expectServerSaved,
  fillDraft,
  manuscriptEditor,
  openAccountMenu,
  readPersistenceDrafts,
  replaceManuscript,
  seedWritingProject,
  writingFixturePath,
} from './postgres-fixture';

const mockShellOrigin = 'http://127.0.0.1:4173';
const shellAssets = fileURLToPath(new URL('../../app/dist/', import.meta.url));
test.use({ baseURL: mockShellOrigin });
test.use({ authFixtureHost: 'localhost' });

async function attachVirtualPasskeyAuthenticator(page: Page): Promise<CDPSession> {
  const session = await page.context().newCDPSession(page);
  await session.send('WebAuthn.enable');
  await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return session;
}

test.beforeEach(async ({ context }) => {
  await context.route(`${mockShellOrigin}/**`, async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const shell = pathname.split('/')[1];
    if (request.method() !== 'GET' || shell !== 'desktop') {
      await route.fulfill({ status: 404 });
      return;
    }
    const shellDirectory = resolve(shellAssets, shell);
    const file =
      pathname === `/${shell}` || pathname === `/${shell}/` ? resolve(shellDirectory, 'index.html') : resolve(shellAssets, `.${pathname}`);
    if (!file.startsWith(shellDirectory + sep)) {
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({ path: file });
  });
});

test.describe.configure({ timeout: 26_000 });

test('an unavailable initial version cannot incorrectly offer the standalone token form', async ({ page }) => {
  await page.route(/\/api\/(?:browser\/)?version$/u, route =>
    route.fulfill({
      status: 401,
      json: { error: 'Edge authentication required', code: 'UNAUTHORIZED' },
    }),
  );
  await page.goto('/desktop/');
  await expect(page.getByRole('heading', { name: 'Codexiaサーバーへ接続できません' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'ページを再読み込み' })).toBeVisible();
  await expect(page.getByLabel('アクセス・トークン')).toHaveCount(0);
});

test('an unauthenticated standalone browser offers Cookie Session sign-in without a static token', async ({ page }) => {
  await page.route('**/api/browser/version', route =>
    route.fulfill({
      json: {
        name: 'codexia',
        version: 'test',
        contractVersion: 2,
        auth: ['oauth-owner', 'oauth-mcp'],
        profile: 'core',
        runtime: {},
        modules: [],
      },
    }),
  );
  await page.route('**/api/session', route =>
    route.fulfill({
      status: 401,
      json: { error: 'Authentication required', code: 'UNAUTHORIZED' },
    }),
  );
  await page.route('**/api/auth/codexia/auth-methods', route => route.fulfill({ json: { passkey: true, oidc: false } }));
  await page.goto('/desktop/');
  await expect(page.getByRole('heading', { name: 'Codexiaへサインイン' })).toBeVisible();
  await expect(page.getByRole('button', { name: signInLabels.passkey })).toBeVisible();
  await expect(page.getByLabel('アクセス・トークン')).toHaveCount(0);
});

test('Desktop console requires the Better Auth owner cookie and returns to a protected draft', async ({
  page,
  authorizeAuthor,
  browserName,
  playwright,
  authorServer,
}) => {
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Console return draft', 'Original manuscript.');
  const draft = 'コンソールへ移動しても保護される原稿。';
  const authoringUrl = page.url();
  const origin = new URL(authoringUrl).origin;
  const scenePath = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}`;
  const sceneUrl = `${origin}${scenePath}`;
  // Keep the draft outstanding across the console round trip, regardless of
  // autosave timing. A successful server receipt correctly removes the journal.
  const holdSceneSave = (route: Route) => (route.request().method() === 'PATCH' ? route.abort('failed') : route.continue());
  await page.route(sceneUrl, holdSceneSave);
  await fillDraft(page, draft);
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    const scope = window as Window & { __consoleDraftFailure?: boolean };
    scope.__consoleDraftFailure = true;
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'persistenceDrafts' && scope.__consoleDraftFailure)
        throw new DOMException('Injected console guard failure', 'QuotaExceededError');
      return original.apply(this, args);
    };
  });
  await replaceManuscript(page, '保護が失敗した場合も画面に残る原稿。');
  await openAccountMenu(page);
  await page.getByRole('button', { name: consoleLabels.title, exact: true }).click();
  await expect.poll(() => page.url()).toBe(authoringUrl);
  await expect(manuscriptEditor(page)).toHaveText('保護が失敗した場合も画面に残る原稿。');
  await expect(page.getByRole('alert').filter({ hasText: '管理コンソールへの移動' })).toBeVisible();
  await page.evaluate(() => {
    (window as Window & { __consoleDraftFailure?: boolean }).__consoleDraftFailure = false;
  });
  await fillDraft(page, draft);
  // Serve the exact Desktop entry from this API fixture. A locally generated
  // app/dist/index.html can name different hashed assets than the prebuilt
  // API's staticDir and leave the console stranded on its loading screen.
  await page.route(
    url => url.origin === origin && (url.pathname === '/console' || url.pathname.startsWith('/console/')),
    async route => {
      const entry = await route.fetch({ url: `${origin}/desktop/` });
      await route.fulfill({ response: entry });
    },
  );

  const ownerCheck = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/codexia/owner-session');
  await openAccountMenu(page);
  await page.getByRole('button', { name: consoleLabels.title, exact: true }).click();
  const confirmed = await ownerCheck;
  expect(confirmed.status()).toBe(200);
  expect(await confirmed.json()).toEqual({ authenticated: true });
  await expect(page.getByRole('heading', { name: consoleLabels.title, exact: true })).toBeVisible();
  // Every management operation group preserves the opaque return location, including the separate Google connection.
  const groups = page.getByRole('navigation', { name: '設定項目' });
  for (const [path, count] of [
    ['security', 1],
    ['members', 1],
    ['identity', 1],
    ['mcp', 1],
    ['consents', 1],
    ['drive-sync', 1],
    ['backups', 1],
  ] as const) {
    await expect(groups.locator(`a[href^="/console/${path}?return="]`)).toHaveCount(count);
  }
  await page.route(`${origin}/api/drive-sync/connection`, route =>
    route.fulfill({
      json: { state: 'disconnected', clientConfigured: false },
    }),
  );
  await groups.locator('a[href^="/console/drive-sync?return="]').click();
  await expect(page.locator('input[type="password"]')).toBeVisible();
  await expect(page.locator('a[href="https://console.cloud.google.com/auth/clients"]')).toBeVisible();
  await expect(page.locator('button[type="submit"]')).toBeDisabled();
  const backupsLink = page.getByRole('navigation', { name: consoleLabels.title }).getByRole('link', { name: 'バックアップ' });
  await expect(backupsLink).toHaveAttribute('href', /^\/console\/backups\?return=[0-9a-f-]{36}$/u);
  await backupsLink.click();
  await expect(page.getByRole('heading', { name: 'バックアップ', exact: true })).toBeVisible();
  const reloadedOwnerCheck = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/codexia/owner-session');
  await page.reload();
  expect((await reloadedOwnerCheck).status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'バックアップ', exact: true })).toBeVisible();
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  const virtualAuthenticator = browserName === 'chromium' ? await attachVirtualPasskeyAuthenticator(page) : undefined;
  const navigation = page.getByRole('navigation', { name: consoleLabels.title });
  await navigation.getByRole('link', { name: 'セキュリティ' }).click();
  await expect(page.getByRole('heading', { name: 'パスキー', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'この端末', exact: true })).toBeVisible();
  expect(await page.getByRole('main').evaluate(main => main.scrollWidth <= main.clientWidth)).toBe(true);
  if (virtualAuthenticator) {
    await page.getByLabel('名前（任意）').fill('Console acceptance');
    await page.getByRole('button', { name: 'パスキーを追加', exact: true }).click({ timeout: 8_000 });
    await expect(page.getByRole('heading', { name: 'Console acceptance', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Console acceptanceの名前を変更' }).click();
    await page.getByLabel('新しい名前').fill('Renamed console passkey');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Renamed console passkey', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Renamed console passkeyの名前を変更' }).click();
    await page.getByLabel('新しい名前').fill('Reconciled console passkey');
    await page.route(
      `${origin}/api/auth/passkey/update-passkey`,
      async route => {
        // Commit the rename on the fixture server, then lose its response in the browser.
        expect((await route.fetch()).status()).toBe(200);
        await route.abort('failed');
      },
      { times: 1 },
    );
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Reconciled console passkey', exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reconciled console passkeyを削除' })).toBeDisabled();
    const deniedDeletion = await page.evaluate(async () => {
      const rows = (await (await fetch('/api/auth/passkey/list-user-passkeys')).json()) as { id: string }[];
      const response = await fetch('/api/auth/passkey/delete-passkey', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: rows[0]?.id }),
      });
      return { status: response.status, code: ((await response.json()) as { code?: string }).code };
    });
    expect(deniedDeletion).toEqual({ status: 403, code: 'OWNER_SECURITY_LAST_PASSKEY' });
  }
  await navigation.locator('a[href^="/console/consents?return="]').click();
  await expect(page).toHaveURL(/\/console\/consents\?return=/u);
  await expect(page.getByRole('list', { name: '保存したアプリ同意' })).toContainText('codexia:api');
  await page.reload();
  await expect(page.getByRole('list', { name: '保存したアプリ同意' })).toContainText('codexia:api');
  expect(await page.getByRole('main').evaluate(main => main.scrollWidth <= main.clientWidth)).toBe(true);
  if (desktopViewport) await page.setViewportSize(desktopViewport);
  const ownerCookie = (await page.context().cookies(origin)).map(({ name, value }) => `${name}=${value}`).join('; ');
  expect(ownerCookie).not.toBe('');
  const csrf = await page.request.post(`${origin}/api/auth/codexia/owner-session`, {
    headers: { Origin: 'https://attacker.example', Cookie: ownerCookie },
    data: {},
  });
  expect(csrf.status()).toBe(403);
  expect(csrf.headers()['cache-control']).toBe('no-store');
  const bearerSessions = await page.request.get(`${origin}/api/auth/list-sessions`, {
    headers: { Origin: origin, Authorization: 'Bearer author-api-token' },
  });
  expect(bearerSessions.status()).toBe(403);
  expect(await bearerSessions.json()).toMatchObject({ code: 'OWNER_SECURITY_COOKIE_REQUIRED' });
  const anonymousRequest = await playwright.request.newContext();
  try {
    const unadmittedIdentity = await anonymousRequest.get(`${origin}/api/auth/codexia/owner-security/identity`, {
      headers: { Origin: origin },
    });
    expect(unadmittedIdentity.status()).toBe(401);
    expect(await unadmittedIdentity.json()).toMatchObject({ code: 'OWNER_SECURITY_SESSION_REQUIRED' });
  } finally {
    await anonymousRequest.dispose();
  }

  const returnButton = page.getByRole('button', { name: '執筆画面へ戻る', exact: true });
  await expect(returnButton).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Codexiaへ戻る', exact: true })).toHaveAttribute('href', authoringUrl.slice(origin.length));
  const serverBeforeReturn = await fixture.author.fetch(scenePath);
  expect(serverBeforeReturn.ok()).toBe(true);
  expect(((await serverBeforeReturn.json()) as { revision: { markdown: string } }).revision.markdown).toBe('Original manuscript.');
  await returnButton.click();
  await expect.poll(() => page.url()).toBe(authoringUrl);
  expect((await readPersistenceDrafts(page)).some(record => record.documentId === fixture.scene.id && record.markdown === draft)).toBe(
    true,
  );
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(manuscriptEditor(page)).toContainText(draft);
  await expect(page.getByRole('heading', { name: fixture.scene.title, exact: true })).toBeVisible();
  await page.unroute(sceneUrl, holdSceneSave);
  const save = page.getByRole('button', { name: /今すぐ保存|保存結果を確認して再試行|作品への保存を再試行/u });
  await expect
    .poll(async () => (await save.isEnabled()) || (await page.locator('.pg-save-state').getAttribute('data-state')) === 'saved')
    .toBe(true);
  if (await save.isEnabled()) await save.click();
  await expectServerSaved(page);
  const savedAfterReturn = await fixture.author.fetch(scenePath);
  expect(savedAfterReturn.ok()).toBe(true);
  expect(((await savedAfterReturn.json()) as { revision: { markdown: string } }).revision.markdown).toBe(draft);

  const signedOutStatus = await page.evaluate(
    async () =>
      (
        await fetch('/api/auth/sign-out', {
          method: 'POST',
          credentials: 'same-origin',
        })
      ).status,
  );
  expect(signedOutStatus).toBe(200);
  // The identity provider button is offered only while the owner's provider is active.
  if (!virtualAuthenticator) await authorServer.activateOwnerOidc();
  const unauthorizedCheck = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/codexia/owner-session');
  await page.goto(`${origin}/console/security`);
  expect((await unauthorizedCheck).status()).toBe(401);
  await expect(page.getByRole('heading', { name: '所有者としてサインイン', exact: true })).toBeVisible();

  const reauthenticatedCheck = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/codexia/owner-session');
  if (virtualAuthenticator) {
    await expect(page.getByRole('button', { name: signInLabels.passkey, exact: true })).toBeVisible();
    await page.getByRole('button', { name: signInLabels.passkey, exact: true }).click();
  } else {
    await expect(page.getByRole('button', { name: signInLabels.identityProvider, exact: true })).toBeVisible();
    await page.getByRole('button', { name: signInLabels.identityProvider, exact: true }).click();
  }
  const reauthenticated = await reauthenticatedCheck;
  expect(reauthenticated.status()).toBe(200);
  expect(await reauthenticated.json()).toEqual({ authenticated: true });
  await expect(page.getByRole('heading', { name: 'セキュリティ', exact: true })).toBeVisible();
  if (virtualAuthenticator) {
    await page.getByRole('button', { name: 'パスキーで再認証' }).click();
    await expect(page.getByText('パスキーで再認証しました。', { exact: true })).toBeVisible();
    const deniedRevoke = await page.evaluate(async () => {
      const current = (await (await fetch('/api/auth/get-session')).json()) as { session: { token: string } };
      const response = await fetch('/api/auth/revoke-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: current.session.token }),
      });
      return { status: response.status, code: ((await response.json()) as { code?: string }).code };
    });
    expect(deniedRevoke).toEqual({ status: 403, code: 'OWNER_SECURITY_CURRENT_SESSION' });
    await page.getByRole('button', { name: '他のすべてのセッションを終了' }).click();
    await page.getByRole('button', { name: '他のセッションを終了する' }).click();
    await expect(page.getByText('現在の端末以外のセッションを終了しました。', { exact: true })).toBeVisible();
    await expect(page.getByRole('list', { name: '有効なセッション' }).getByRole('listitem')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'この端末', exact: true })).toBeVisible();
  }

  const ownerSessionWithBearer = `${origin}/api/auth/codexia/owner-session`;
  const sendBearerToOwnerSession = async (route: Route) => {
    const response = await route.fetch({
      headers: { ...route.request().headers(), authorization: 'Bearer not-an-owner-session' },
    });
    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'OWNER_SESSION_COOKIE_REQUIRED' });
    await route.fulfill({ response });
  };
  await page.route(ownerSessionWithBearer, sendBearerToOwnerSession);
  await page.reload();
  await expect(page.getByRole('heading', { name: '管理権限がありません', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: consoleLabels.title })).toHaveCount(0);
  await page.unroute(ownerSessionWithBearer, sendBearerToOwnerSession);
  await virtualAuthenticator?.detach();

  // A browser that blocks storage must still offer one safe way back from the unavailable console.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new DOMException('Storage is blocked for this document', 'SecurityError');
      },
    });
  });
  await page.route(ownerSessionWithBearer, route => route.fulfill({ status: 503 }));
  await page.reload();
  await expect(page.getByRole('heading', { name: '管理コンソールを利用できません', exact: true })).toBeVisible();
  await expect(returnButton).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Codexiaへ戻る', exact: true })).toHaveAttribute('href', '/desktop/');
  await returnButton.click();
  await expect(page).toHaveURL(`${origin}/desktop/`);
});

test('a failed Cookie Session logout keeps the editor protected and lets the author retry', async ({ page, authorizeAuthor }) => {
  await createOAuthWritingFixture(authorizeAuthor, page);
  let logoutRequests = 0;
  await page.route('**/api/auth/sign-out', async route => {
    logoutRequests += 1;
    if (logoutRequests === 1) {
      await route.abort();
      return;
    }
    await route.continue();
  });

  await openAccountMenu(page);

  await page.getByRole('button', { name: 'ログアウト', exact: true }).click();
  await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeVisible();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('body > .pg-print-document')).toHaveCount(0);
  await expect(page.getByLabel('アクセス・トークン')).toHaveCount(0);
  await page.getByRole('button', { name: 'ログアウトを再試行' }).click();
  await expect(page.getByRole('button', { name: signInLabels.passkey })).toBeVisible();
  expect(logoutRequests).toBe(2);
  const session = await page.request.get(new URL('/api/auth/get-session', page.url()).href);
  expect(session.ok()).toBe(true);
  expect(await session.json()).toBeNull();
});

// A dispatched pageshow starts the session check of a restored page. It does not restore anything from bfcache.
test('a pageshow session check gives the manuscript its focus, caret and Undo history back', async ({ page, authorizeAuthor }) => {
  await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Return focus', 'Manuscript.');
  await manuscriptEditor(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type('ab');
  await page.keyboard.press('ArrowLeft');

  let confirm!: () => void;
  const confirmed = new Promise<void>(resolve => {
    confirm = resolve;
  });
  await page.route('**/api/session', async route => {
    await confirmed;
    await route.continue();
  });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(manuscriptEditor(page)).toBeHidden();
  confirm();

  await expect(manuscriptEditor(page)).toBeFocused();
  await page.keyboard.type('X');
  await expect(manuscriptEditor(page)).toHaveText('Manuscript.aXb');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(manuscriptEditor(page)).toHaveText('Manuscript.ab');
});

test('a failed pageshow session check cannot retry logout while the latest manuscript is unprotected', async ({
  page,
  authorizeAuthor,
}) => {
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Unprotected logout retry', 'Initial manuscript.');
  await fillDraft(page, 'Previously protected manuscript.');
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'persistenceDrafts') throw new DOMException('Injected browser journal failure', 'QuotaExceededError');
      return original.apply(this, args);
    };
  });
  await replaceManuscript(page, 'Latest manuscript that failed browser protection.');
  await expect(manuscriptEditor(page)).toHaveText('Latest manuscript that failed browser protection.');

  let sessionUnavailable = false;
  let logoutRequests = 0;
  await page.route('**/api/session', route =>
    sessionUnavailable ? route.fulfill({ status: 503, json: { error: 'Session check unavailable' } }) : route.continue(),
  );
  await page.route('**/api/auth/sign-out', async route => {
    logoutRequests += 1;
    await route.continue();
  });
  sessionUnavailable = true;
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeVisible();
  await page.getByRole('button', { name: 'ログアウトを再試行' }).click();
  expect(logoutRequests).toBe(0);
  await expect(page.getByRole('alert')).toBeVisible();

  sessionUnavailable = false;
  await page.getByRole('button', { name: '再試行', exact: true }).click();
  await expect(manuscriptEditor(page)).toHaveText('Latest manuscript that failed browser protection.');
  await expect(page.getByRole('heading', { name: fixture.scene.title, exact: true })).toBeVisible();
  expect(logoutRequests).toBe(0);
});

test('recovery-session failure cannot discard an unjournaled manuscript through logout retry', async ({ page, authorizeAuthor }) => {
  // Authoritative acceptance for #454: simulate an IndexedDB draft failure
  // and an independently failing session refresh on a real PostgreSQL document.
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  // Wait for the persisted manuscript to be hydrated before injecting an
  // IndexedDB failure; otherwise the initial document can arrive after replacement.
  await expect(manuscriptEditor(page)).toHaveText('最初の本文。次の文章です。');
  let unavailable = false;
  let logoutRequests = 0;
  let saveRequests = 0;
  await page.route('**/api/session', route =>
    unavailable ? route.fulfill({ status: 503, json: { error: 'Temporary authentication outage' } }) : route.continue(),
  );
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/auth/sign-out') logoutRequests += 1;
  });
  await page.route('**/api/v1/persistence/projects/*/documents/*', route => {
    if (route.request().method() === 'PATCH') saveRequests += 1;
    return route.continue();
  });

  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    const scope = window as Window & { __recoveryJournalWritesDenied?: boolean };
    scope.__recoveryJournalWritesDenied = true;
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'persistenceDrafts' && scope.__recoveryJournalWritesDenied) {
        throw new DOMException('Synthetic draft quota failure', 'QuotaExceededError');
      }
      return original.apply(this, args);
    };
  });

  const currentInput = '復帰中も喪失させない未保護の入力。';
  await replaceManuscript(page, currentInput);
  await expect(manuscriptEditor(page)).toHaveText(currentInput);
  await expect(page.locator('.pg-save-state')).toHaveAttribute('data-state', 'uncertain');
  expect((await readPersistenceDrafts(page)).some(draft => draft.documentId === scene.id && draft.markdown === currentInput)).toBe(false);

  unavailable = true;
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeVisible();
  await page.getByRole('button', { name: 'ログアウトを再試行' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(logoutRequests, 'no logout request can precede durable draft protection').toBe(0);
  expect(saveRequests, 'no document patch may have protected the input in PostgreSQL').toBe(0);
  const server = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}`);
  expect(server.ok()).toBe(true);
  expect(((await server.json()) as { revision: { markdown: string } }).revision.markdown).not.toContain(currentInput);

  await page.evaluate(() => {
    (window as Window & { __recoveryJournalWritesDenied?: boolean }).__recoveryJournalWritesDenied = false;
  });
  await page.getByRole('button', { name: 'ログアウトを再試行' }).click();
  await expect(page.getByRole('button', { name: signInLabels.passkey })).toBeVisible();
  expect(logoutRequests, 'only the protected retry is allowed to send logout').toBe(1);
  expect((await readPersistenceDrafts(page)).some(draft => draft.documentId === scene.id && draft.markdown === currentInput)).toBe(true);
});

test('an interrupted initial project bootstrap resumes after persisted pageshow', async ({ browser, authorizeAuthor }) => {
  for (const abort of [false, true]) {
    // Keep each resume case independent: an already-open authenticated tab can
    // persist a selected project into shared localStorage and bypass the list
    // bootstrap this test is specifically pausing.
    const context = await browser.newContext();
    const resumed = await context.newPage();
    let requests = 0;
    let release!: () => void;
    let started!: () => void;
    let retryStarted!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const pending = new Promise<void>(resolve => {
      started = resolve;
    });
    const retried = new Promise<void>(resolve => {
      retryStarted = resolve;
    });
    await resumed.route('**/api/v1/persistence/projects*', async route => {
      requests += 1;
      if (requests > 1) {
        retryStarted();
        return route.continue();
      }
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      started();
      await held;
      if (abort) await route.abort('failed').catch(() => undefined);
      else await route.fulfill({ response }).catch(() => undefined);
    });
    try {
      await Promise.all([
        authorizeAuthor('desktop', resumed),
        test.step('E2E phase: resume-held-initial-project-request', async () => {
          await pending;
          await resumed.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
          await resumed.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
          release();
          await retried;
        }),
      ]);
      await expect(libraryHeading(resumed)).toBeVisible({ timeout: 15_000 });
      expect(requests).toBeGreaterThanOrEqual(2);
      await expect(resumed.getByRole('alert')).toHaveCount(0);
    } finally {
      release();
      await context.close();
    }
  }
});

test('the library shows creation guidance only after a successful empty project list', async ({ page, authorizeAuthor }) => {
  const author = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
  const { project } = await seedWritingProject(author.fetch, author.origin, 'Library retry project', 'A saved manuscript.');
  let reads = 0;
  let started!: () => void;
  let release!: () => void;
  const requested = new Promise<void>(resolve => {
    started = resolve;
  });
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(/\/api\/v1\/persistence\/projects(?:\?|$)/u, async route => {
    if (++reads > 1) return route.continue();
    started();
    await held;
    await route.fulfill({ status: 503, json: { code: 'PERSISTENCE_UNAVAILABLE', error: 'Library unavailable' } });
  });
  const empty = page.getByRole('heading', { name: '最初の作品を作成してください' });
  try {
    await Promise.all([
      authorizeAuthor('desktop', page, { path: '/desktop/' }),
      test.step('E2E phase: observe-held-project-list-before-failure', async () => {
        await requested;
        await expect(empty).toHaveCount(0);
        release();
      }),
    ]);
  } finally {
    release();
  }
  await expect(page.getByRole('alert').filter({ hasText: 'Library unavailable' })).toBeVisible();
  await expect(empty).toHaveCount(0);
  await page.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
  await expect(page.locator(`a[href="/desktop/projects/${project.id}"]`)).toBeVisible();
  await expect(empty).toHaveCount(0);
});

test('direct-link, active scene, and project activation resume after persisted pageshow', async ({ page, authorizeAuthor }) => {
  const author = await authorizeAuthor('desktop');
  const initial = 'The first line of the story.';
  const { project, scene, second } = await seedWritingProject(author.fetch, author.origin, 'Scene One', initial);
  let reads = 0;
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  const pending = new Promise<void>(resolve => {
    started = resolve;
  });
  await page.route(`**/api/v1/persistence/projects/${project.id}/documents/${scene.id}`, async route => {
    reads += 1;
    if (reads > 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    started();
    await held;
    await route.fulfill({ response }).catch(() => undefined);
  });
  try {
    await Promise.all([
      authorizeAuthor('desktop', page, { path: writingFixturePath('desktop', project, scene) }),
      test.step('E2E phase: resume-held-document-request', async () => {
        await pending;
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
        release();
      }),
    ]);
  } finally {
    release();
  }
  await expect(manuscriptEditor(page)).toContainText(initial);
  expect(reads).toBeGreaterThanOrEqual(2);
  await page
    .locator('.pg-document-list')
    .getByRole('treeitem', { name: new RegExp(second.title) })
    .click();
  await expect(manuscriptEditor(page)).toContainText('最初の本文。');
  await page.goBack();
  await expect(manuscriptEditor(page)).toContainText(initial);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
