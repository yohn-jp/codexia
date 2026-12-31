import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { delegationPreset } from '@codexia/contracts';
import { type BrowserContext, expect, test } from '@playwright/test';
import { consoleLabels } from '../../app/src/console/labels.js';
import { signInLabels } from '../../app/src/sign-in-labels.js';
import type { BetterAuthFixture } from '../../packages/api/test/fixtures/better-auth-server.js';
import { signInAuthorBrowser, startAuthorBrowserFixture } from './author-oauth-server';
import { openAccountMenu } from './postgres-fixture';

const fixtureDatabaseUrl = process.env.CODEXIA_WEB_OAUTH_TEST_DATABASE_URL ?? process.env.CODEXIA_E2E_DATABASE_URL;

async function disposableDatabase(): Promise<string> {
  assert.ok(fixtureDatabaseUrl, 'Cookie Session acceptance requires a disposable PostgreSQL database');
  const database = new URL(fixtureDatabaseUrl);
  const databaseName = decodeURIComponent(database.pathname.slice(1));
  const ciFixtureDatabase =
    process.env.CI === 'true' && database.hostname === 'postgres' && /^codexia_ci_[a-f0-9]{32}$/u.test(databaseName);
  const optedLocalFixtureDatabase =
    process.env.CODEXIA_AUTH_TEST_DISPOSABLE === '1' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) &&
    databaseName === 'codexia_web_oauth_test';
  assert.ok(
    optedLocalFixtureDatabase || ciFixtureDatabase,
    'Auth fixture database must be explicitly opted-in or uniquely disposable in CI',
  );
  assert.ok(!database.search && !database.hash, 'Auth fixture URL must not include query parameters or fragments');
  return fixtureDatabaseUrl;
}

/** Holds a routed request until the test has looked at the screen while it is in flight. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { open: () => open(), opened };
}

test.describe.configure({ timeout: 32_000 });

async function closeBrowserAndServer(context: BrowserContext, server: BetterAuthFixture): Promise<void> {
  // The test owns these browser routes and background requests; do not leave them open while the fixture waits for HTTP shutdown.
  try {
    await context.close();
  } finally {
    await server.close();
  }
}

test('Desktop Cookie Session admits an owner without browser OAuth credentials', async ({ page, context }) => {
  const server = await startAuthorBrowserFixture({
    databaseUrl: await disposableDatabase(),
    profile: process.env.CODEXIA_PROFILE ?? 'core',
    apiHostname: 'localhost',
  });
  try {
    const response = await page.goto(`${server.apiOrigin}/desktop/`);
    expect(response?.status()).toBe(200);
    const authorizationHeaders: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/') && request.headers().authorization) authorizationHeaders.push(request.url());
    });
    await signInAuthorBrowser(page, server, 'desktop');
    const session = await page.evaluate(async () => {
      const response = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' });
      return { status: response.status, body: (await response.json()) as { userId?: unknown } };
    });
    expect(session.status).toBe(200);
    expect(typeof session.body.userId).toBe('string');
    expect(session.body.userId).not.toBe('');
    expect(authorizationHeaders).toEqual([]);
    const cookies = await page.context().cookies(server.apiOrigin);
    const ownerCookie = cookies.find(cookie => cookie.name.includes('session'));
    expect(ownerCookie?.httpOnly).toBe(true);
  } finally {
    await closeBrowserAndServer(context, server);
  }
});

test('Native iOS OAuth grant consent remains available with effect-only scopes', async ({ page, context }) => {
  const server = await startAuthorBrowserFixture({
    databaseUrl: await disposableDatabase(),
    profile: process.env.CODEXIA_PROFILE ?? 'core',
    apiHostname: 'localhost',
  });
  try {
    const state = crypto.randomUUID();
    const verifier = Buffer.from(crypto.randomUUID() + crypto.randomUUID()).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = new URL(`${server.issuer}/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      client_id: server.iosClientId,
      redirect_uri: 'jp.yohn.codexia:/oauth2redirect',
      response_type: 'code',
      scope: 'codexia:api offline_access',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: server.audience,
    }).toString();
    await server.activateOwnerOidc();
    await page.goto(authorize.href);
    await expect(page).toHaveURL(/\/oauth\/login/u);
    await page.getByRole('button', { name: signInLabels.identityProvider }).click();
    await expect(page).toHaveURL(/\/oauth\/consent/u);
    await expect(page.getByText('Codexia iOS', { exact: true })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: /^codexia:api — / })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: /^offline_access — / })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: /^openid — / })).toHaveCount(0);
    // Capture the one-time consent response before navigation to the native custom-scheme
    // callback disposes its page-bound response body. route.fetch performs the POST exactly once.
    let continuation: { url?: unknown } | null = null;
    await page.route(
      url => url.origin === server.apiOrigin && url.pathname === '/api/auth/oauth2/consent',
      async route => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        continuation = (await response.json()) as { url?: unknown };
        await route.fulfill({ response });
      },
    );
    await page.getByRole('button', { name: '許可して続ける' }).click();
    await expect
      .poll(() => continuation, { message: 'consent POST must resolve before native navigation', timeout: 15_000 })
      .not.toBeNull();
    const result = continuation as { url?: unknown } | null;
    if (!result) throw new Error('Consent POST did not complete');
    expect(typeof result.url).toBe('string');
    const callback = new URL(String(result.url));
    expect(callback.protocol).toBe('jp.yohn.codexia:');
    expect(callback.searchParams.get('state')).toBe(state);
    expect(callback.searchParams.get('code')).toBeTruthy();
  } finally {
    await closeBrowserAndServer(context, server);
  }
});

const ownerConsoleTest = test.extend<{ authorServer: BetterAuthFixture }>({
  authorServer: async ({ context }, use) => {
    assert.ok(fixtureDatabaseUrl, 'Owner Console acceptance requires a disposable PostgreSQL database');
    const server = await startAuthorBrowserFixture({
      databaseUrl: fixtureDatabaseUrl,
      profile: process.env.CODEXIA_PROFILE ?? 'core',
      apiHostname: 'localhost',
    });
    try {
      await use(server);
    } finally {
      await closeBrowserAndServer(context, server);
    }
  },
});

ownerConsoleTest(
  'Owner Console manages a provider that signs the same owner in: activation, rotation, re-enable, lost response and removal',
  async ({ page, authorServer }) => {
    await authorServer.issueIosOAuthTokens();
    await authorServer.restartApi();
    const origin = authorServer.apiOrigin;
    await signInAuthorBrowser(page, authorServer, 'desktop');
    const authenticator = await page.context().newCDPSession(page);
    await authenticator.send('WebAuthn.enable');
    await authenticator.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    try {
      // Every management command re-authenticates the owner with a Passkey.
      await page.goto(`${origin}/console/security`);
      await page.getByLabel('名前（任意）').fill('Provider key');
      await page.getByRole('button', { name: 'パスキーを追加', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Provider key', exact: true })).toBeVisible();

      await page.goto(`${origin}/console/identity`);
      await page.getByRole('button', { name: 'ログイン方式を設定', exact: true }).click();
      await page.getByRole('dialog').getByLabel('Issuer URL').fill(authorServer.upstreamOidcIssuer);
      await page.getByLabel('クライアントID').fill('codexia-fixture-client');
      await page.getByLabel('クライアントシークレット').fill('fixture-oidc-client-secret-with-sufficient-length');
      await page.getByRole('button', { name: '候補を登録', exact: true }).click();
      await page.getByRole('button', { name: 'プロバイダーで本人確認', exact: true }).click();
      await page.getByRole('button', { name: '有効化', exact: true }).click();
      await expect(page.getByText('有効です。このプロバイダーでサインインできます。', { exact: true })).toBeVisible();

      // Users are invited and the unused invitation withdrawn from their own console section.
      await page.goto(`${origin}/console/members`);
      const invite = page.getByRole('button', { name: '利用者を招待', exact: true });
      const inviteDialog = page.getByRole('dialog');
      await invite.click();
      await inviteDialog.getByRole('textbox', { name: 'メールアドレス' }).fill('member@example.test');
      await inviteDialog.getByRole('button', { name: '内容を確認', exact: true }).click();
      await inviteDialog.getByRole('button', { name: 'パスキーで認証して招待', exact: true }).click();
      await expect(inviteDialog.getByLabel('招待URL', { exact: true })).toHaveValue(/\/oauth\/login#invitation=/u);
      await inviteDialog.getByRole('button', { name: '閉じる', exact: true }).click();
      await expect(invite).toBeFocused();
      const invitations = page.getByRole('list', { name: '未使用の招待' });
      await expect(invitations).toContainText('member@example.test');
      await expect(invitations).toContainText(`issuer: ${authorServer.upstreamOidcIssuer}`);
      await invitations.getByRole('button', { name: '取り消す', exact: true }).click();
      await expect(inviteDialog).toContainText(`issuer: ${authorServer.upstreamOidcIssuer}`);
      await inviteDialog.getByRole('button', { name: 'パスキーで認証して取り消す', exact: true }).click();
      await expect(page.getByText('未使用の招待はありません。', { exact: true })).toBeVisible();

      await page.context().clearCookies();
      await page.goto(`${origin}/console/identity`);
      await page.getByRole('button', { name: signInLabels.identityProvider, exact: true }).click();
      await expect(page.getByRole('heading', { name: '外部IDプロバイダー', exact: true })).toBeVisible();
      const active = page.getByText('有効です。このプロバイダーでサインインできます。', { exact: true });
      const disabled = page.getByText('無効です。このプロバイダーではサインインできません。', { exact: true });
      await expect(active).toBeVisible();

      // Rotation replaces the record only after the new one is verified and activated.
      await page.getByRole('button', { name: '設定を変更', exact: true }).click();
      await page.getByRole('dialog').getByLabel('Issuer URL').fill(authorServer.upstreamOidcIssuer);
      await page.getByLabel('クライアントID').fill('codexia-fixture-client');
      await page.getByLabel('クライアントシークレット').fill('rotated-oidc-client-secret-with-sufficient-length');
      await page.getByRole('button', { name: '候補を登録', exact: true }).click();
      await page.getByRole('button', { name: 'プロバイダーで本人確認', exact: true }).click();
      await page.getByRole('button', { name: '有効化', exact: true }).click();
      await expect(active).toBeVisible();
      await expect(page.getByRole('button', { name: '候補を削除', exact: true })).toHaveCount(0);

      // A lost response is settled by refetching: first a committed command, then one that never arrived.
      const disablePath = '**/api/auth/codexia/owner-security/oidc/disable';
      await page.route(disablePath, async route => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('connectionreset');
      });
      await page.getByRole('button', { name: '無効化', exact: true }).click();
      await page.getByRole('button', { name: 'パスキーで認証して無効化', exact: true }).click();
      await expect(page.getByText('応答は届きませんでしたが、操作が反映されたことを確認しました。', { exact: true })).toBeVisible();
      await expect(disabled).toBeVisible();
      await page.unroute(disablePath);

      await page.getByRole('button', { name: 'プロバイダーで本人確認', exact: true }).click();
      await page.getByRole('button', { name: '有効化', exact: true }).click();
      await expect(active).toBeVisible();

      await page.route(disablePath, route => route.abort('connectionreset'));
      await page.getByRole('button', { name: '無効化', exact: true }).click();
      await page.getByRole('button', { name: 'パスキーで認証して無効化', exact: true }).click();
      await expect(page.getByText('操作の反映を確認できませんでした。状態を再取得して確認してください。', { exact: true })).toBeVisible();
      await expect(active).toBeVisible();
      await page.getByRole('button', { name: '状態を再取得', exact: true }).click();
      await expect(active).toBeVisible();
      await page.unroute(disablePath);

      await page.getByRole('button', { name: '無効化', exact: true }).click();
      await page.getByRole('button', { name: 'パスキーで認証して無効化', exact: true }).click();
      await page.getByRole('button', { name: '設定を削除', exact: true }).click();
      await page.getByRole('button', { name: 'パスキーで認証して設定を削除', exact: true }).click();
      await expect(page.getByText('管理プロバイダーは未登録です。', { exact: true })).toBeVisible();
    } finally {
      await authenticator.send('WebAuthn.disable');
    }
  },
);

ownerConsoleTest('Owner Console permits, changes and removes an external AI client', async ({ page, authorServer }) => {
  await authorServer.issueIosOAuthTokens();
  await authorServer.restartApi();
  const origin = authorServer.apiOrigin;
  await signInAuthorBrowser(page, authorServer, 'desktop');
  const authenticator = await page.context().newCDPSession(page);
  await authenticator.send('WebAuthn.enable');
  await authenticator.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  try {
    await page.goto(`${origin}/console/security`);
    await page.getByLabel('名前（任意）').fill('MCP key');
    await page.getByRole('button', { name: 'パスキーを追加', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'MCP key', exact: true })).toBeVisible();
    const titles = await page.evaluate(async () => {
      const created: string[] = [];
      for (const title of ['外部AIに渡す作品', '外部AIに追加する作品']) {
        const unique = `${title} ${crypto.randomUUID().slice(0, 8)}`;
        const response = await fetch('/api/v1/persistence/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
          body: JSON.stringify({ title: unique }),
        });
        if (!response.ok) throw new Error(`Project creation failed (${response.status})`);
        created.push(unique);
      }
      return created;
    });
    const [first = '', second = ''] = titles;

    // A modal stays open while it is writing: the security modal of the writing screen.
    const security = page.getByRole('dialog', { name: '認証とセキュリティ' });
    const held = gate();
    await page.goto(`${origin}/desktop/`);
    await openAccountMenu(page);
    await page.getByRole('button', { name: '認証・セキュリティ', exact: true }).click();
    await page.route('**/api/auth/passkey/update-passkey', async route => {
      await held.opened;
      await route.continue();
    });
    await security.getByRole('button', { name: 'MCP keyの名前を変更', exact: true }).click();
    await security.getByRole('button', { name: '保存', exact: true }).click();
    await expect(security.getByRole('button', { name: '閉じる', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(security).toBeVisible();
    held.open();
    await expect(security.getByRole('button', { name: '閉じる', exact: true })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(security).toHaveCount(0);
    const clientId = `https://${crypto.randomUUID()}.example.com/oauth/client.json`;
    const host = new URL(clientId).hostname;
    const permitted = page.getByRole('list', { name: '許可した外部AI' }).getByRole('listitem').filter({ hasText: host });

    await page.goto(`${origin}/console/mcp`);
    const dialog = page.getByRole('dialog');
    const add = page.getByRole('button', { name: '外部AIを追加', exact: true });
    const identifier = dialog.getByLabel('クライアントの識別URL');
    const next = dialog.getByRole('button', { name: '次へ', exact: true });
    const save = dialog.getByRole('button', { name: 'パスキーで認証して保存', exact: true });
    const close = dialog.getByRole('button', { name: '閉じる', exact: true });
    // Keyboard only: open, choose, correct the URL, then leave without saving. Focus returns to the invoker.
    await add.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveAccessibleName('外部AIを追加');
    await expect(next).toBeDisabled();
    await dialog.getByRole('radio', { name: 'Gemini Business' }).check();
    await expect(dialog).toContainText('現行方式では接続未確認です。');
    await expect(next).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(add).toBeFocused();
    await expect(page.getByRole('list', { name: '許可した外部AI' }).filter({ hasText: host })).toHaveCount(0);
    await add.click();
    await dialog.getByRole('radio', { name: 'ChatGPT' }).check();
    await dialog.getByText('識別URLを確認・修正', { exact: true }).click();
    await expect(identifier).toHaveValue('https://chatgpt.com/oauth/client.json');
    await identifier.fill(clientId);
    await next.click();
    await expect(dialog.getByRole('heading', { name: '作品ごとの許可を設定してください' })).toBeFocused();
    await page.getByLabel(first, { exact: true }).selectOption('propose');
    await expect(page.getByLabel(first, { exact: true })).toHaveValue('propose');
    await page.getByRole('button', { name: '内容を確認', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: `${host} に次の作品を許可します`, exact: true })).toBeFocused();
    await expect(page.getByText(`${first}（提案 /`, { exact: false })).toBeVisible();
    const saving = gate();
    await page.route('**/api/auth/codexia/owner-security/mcp-clients/set', async route => {
      await saving.opened;
      await route.continue();
    });
    await save.click();
    await expect(dialog.getByRole('button', { name: 'キャンセル', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    saving.open();
    await expect(dialog.getByRole('heading', { name: 'Codexiaでの許可が保存されました', exact: true })).toBeVisible();
    await page.unroute('**/api/auth/codexia/owner-security/mcp-clients/set');
    await expect(dialog.getByLabel('接続先URL', { exact: true })).toHaveValue(`${origin}/mcp`);
    // The chosen preset's URL was rewritten, so the saved client is not that product.
    await expect(dialog.getByRole('link', { name: 'OpenAIの開発者モードの案内' })).toHaveCount(0);
    await close.click();

    await page.reload();
    await expect(permitted).toContainText(`作品: ${first}（提案 /`);
    await permitted.getByRole('button', { name: '作品・権限を変更', exact: true }).click();
    await page.getByLabel(second, { exact: true }).selectOption('apply');
    await page.getByRole('button', { name: '内容を確認', exact: true }).click();
    await expect(page.getByText(`${second}（共同執筆 /`, { exact: false })).toBeVisible();
    await expect(page.getByText('権限の変更により既存の接続は失効します。外部AIで再接続してください。', { exact: true })).toBeVisible();
    await save.click();
    await expect(dialog.getByRole('heading', { name: 'Codexiaでの許可が保存されました', exact: true })).toBeVisible();
    await expect(dialog.getByLabel('接続先URL', { exact: true })).toHaveValue(`${origin}/mcp`);
    await close.click();
    await page.reload();
    await expect(permitted).toContainText(`作品: ${first}（提案 /`);
    await expect(permitted).toContainText(`作品: ${second}（共同執筆 /`);

    await permitted.getByRole('button', { name: '作品・権限を変更', exact: true }).click();
    await expect(page.getByLabel(second, { exact: true })).toHaveValue('apply');
    await page.getByLabel(first, { exact: true }).selectOption('none');
    await page.getByRole('button', { name: '内容を確認', exact: true }).click();

    // An independently loaded owner tab revokes coauthor access using the still-fresh owner session.
    // The first tab must abandon its stale confirmation, never retry it with the newly loaded revision.
    const other = await page.context().newPage();
    try {
      await other.goto(`${origin}/console/mcp`);
      const otherPermitted = other.getByRole('list', { name: '許可した外部AI' }).getByRole('listitem').filter({ hasText: host });
      await expect(otherPermitted).toContainText(`作品: ${second}（共同執筆 /`);
      const status = await other.evaluate(
        async ({ clientId, propose }) => {
          const endpoint = '/api/auth/codexia/owner-security/mcp-clients';
          const response = await fetch(endpoint, { cache: 'no-store' });
          if (!response.ok) throw new Error('Client permissions could not be read');
          const list = (await response.json()) as {
            revision: number;
            clients: Array<{ clientId: string; delegations: import('@codexia/contracts').ProjectDelegations }>;
          };
          const client = list.clients.find(item => item.clientId === clientId);
          if (!client) throw new Error('Client not found');
          const saved = await fetch(`${endpoint}/set`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clientId,
              delegations: Object.fromEntries(Object.keys(client.delegations).map(id => [id, propose])),
              revision: list.revision,
            }),
          });
          return saved.status;
        },
        { clientId, propose: delegationPreset('propose') },
      );
      expect(status).toBe(200);
      await other.reload();
      await expect(otherPermitted).toContainText(`作品: ${second}（提案 /`);
    } finally {
      await other.close();
    }
    await page.bringToFront();
    await page.getByRole('button', { name: 'パスキーで認証して保存', exact: true }).click();
    await expect(page.getByText('一覧が更新されていたため、変更していません。確認してやり直してください。', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'パスキーで認証して保存', exact: true })).toHaveCount(0);
    await expect(permitted).toContainText(`作品: ${first}（提案 /`);
    await expect(permitted).toContainText(`作品: ${second}（提案 /`);
    await expect(dialog).toHaveCount(0);

    await permitted.getByRole('button', { name: '作品・権限を変更', exact: true }).click();
    await expect(page.getByLabel(second, { exact: true })).toHaveValue('propose');
    await page.getByLabel(first, { exact: true }).selectOption('none');
    await page.getByRole('button', { name: '内容を確認', exact: true }).click();
    await save.click();
    await expect(dialog.getByRole('heading', { name: 'Codexiaでの許可が保存されました', exact: true })).toBeVisible();
    await expect(dialog.getByLabel('接続先URL', { exact: true })).toHaveValue(`${origin}/mcp`);
    await close.click();
    await page.reload();
    await expect(permitted).toContainText(`作品: ${second}（提案 /`);
    await expect(permitted).not.toContainText(first);

    // The guide reopens from the list without saving anything.
    await permitted.getByRole('button', { name: '接続方法を表示', exact: true }).click();
    await expect(dialog.getByLabel('接続先URL', { exact: true })).toHaveValue(`${origin}/mcp`);
    await close.click();

    // A lost response is never reported as saved: the confirmation is dropped and the list is read again.
    const setPath = '**/api/auth/codexia/owner-security/mcp-clients/set';
    await page.route(setPath, async route => {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('connectionreset');
    });
    await permitted.getByRole('button', { name: '作品・権限を変更', exact: true }).click();
    await page.getByLabel(second, { exact: true }).selectOption('read');
    await page.getByRole('button', { name: '内容を確認', exact: true }).click();
    await save.click();
    await expect(page.getByText('操作結果を確認できませんでした。再取得した一覧を確認してください。', { exact: true })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(permitted).toContainText(`作品: ${second}（閲覧・分析 /`);
    await page.unroute(setPath);

    await permitted.getByRole('button', { name: '許可を削除', exact: true }).click();
    await dialog.getByRole('button', { name: 'パスキーで認証して削除', exact: true }).click();
    await expect(page.getByText('許可を削除し、接続と同意を失効しました。', { exact: true })).toBeVisible();
    await expect(add).toBeFocused();
    await page.reload();
    await expect(page.getByRole('heading', { name: '外部AI（MCP）', exact: true })).toBeVisible();
    await expect(permitted).toHaveCount(0);

    // An additional user's modal carries focus to each step. Only the screen is exercised; the server rules have API tests.
    const projectId = await page.evaluate(async title => {
      const listed = (await (await fetch('/api/v1/persistence/projects?limit=200')).json()) as {
        projects: { id: string; title: string }[];
      };
      return listed.projects.find(project => project.title === title)?.id ?? '';
    }, first);
    let delegations: Record<string, unknown> | null = null;
    await page.route('**/api/session', async route => {
      const response = await route.fetch();
      const session = (await response.json()) as object;
      const principal = { role: 'member', createProjects: false, projects: [{ projectId, permissions: ['read', 'propose'] }] };
      await route.fulfill({ response, json: { ...session, principal } });
    });
    await page.route('**/api/auth/codexia/member/mcp-clients**', async route => {
      if (route.request().method() === 'POST')
        delegations = (route.request().postDataJSON() as { delegations: Record<string, unknown> }).delegations;
      await route.fulfill({ json: { availableClientIds: [clientId], clients: delegations ? [{ clientId, delegations }] : [] } });
    });
    await page.goto(`${origin}/desktop/`);
    await openAccountMenu(page);
    await page.getByRole('button', { name: '外部AI', exact: true }).click();
    await dialog.getByLabel('クライアント', { exact: true }).selectOption(clientId);
    await dialog.getByLabel(first, { exact: true }).selectOption('propose');
    await dialog.getByRole('button', { name: '内容を確認', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: '許可の内容を確認してください' })).toBeFocused();
    await dialog.getByRole('button', { name: '戻る', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: '許可の一覧と設定' })).toBeFocused();
    await dialog.getByRole('button', { name: '内容を確認', exact: true }).click();
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: 'Codexiaでの許可が保存されました' })).toBeFocused();
    await dialog.getByRole('button', { name: '一覧に戻る', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: '許可の一覧と設定' })).toBeFocused();
    await dialog.getByRole('button', { name: '接続方法を表示', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: `${host} の接続方法` })).toBeFocused();
    await page.unrouteAll({ behavior: 'wait' });
  } finally {
    await authenticator.send('WebAuthn.disable');
  }
});

ownerConsoleTest(
  'Owner Console manages Passkeys and sessions and revokes an OAuth grant after Passkey authentication',
  async ({ page, authorServer }) => {
    // The first fixture runtime registers clients. The restart starts the ordinary
    // runtime with the confirmed owner and registered clients already configured.
    const iosGrant = await authorServer.issueIosOAuthTokens();
    await authorServer.restartApi();
    const origin = authorServer.apiOrigin;
    expect((await fetch(`${origin}/api/session`, { headers: { authorization: `Bearer ${iosGrant.accessToken}` } })).status).toBe(200);
    await page.goto(`${origin}/console/security`);
    await expect(page.getByRole('heading', { name: '所有者としてサインイン' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'パスキー', exact: true })).toHaveCount(0);

    await signInAuthorBrowser(page, authorServer, 'desktop');
    // Keep the browser's current OAuth-linked session and create a distinct session to revoke.
    await authorServer.createFreshOwnerSession();
    const consoleEntry = await page.goto(`${origin}/console`);
    expect(consoleEntry?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: consoleLabels.title, exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'セキュリティ', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'セキュリティ', exact: true })).toBeVisible();
    const sessions = page.getByRole('list', { name: '有効なセッション' });
    const current = sessions.getByRole('listitem').filter({ hasText: '現在の端末' });
    await expect(current).toBeVisible();
    await expect(sessions.getByRole('listitem')).toHaveCount(2);
    await expect(current.getByRole('button', { name: /セッションを終了/u })).toHaveCount(0);

    const authenticator = await page.context().newCDPSession(page);
    await authenticator.send('WebAuthn.enable');
    const newAuthenticator = () =>
      authenticator.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
    try {
      const passkeys = page.getByRole('list', { name: '登録済みのパスキー' });
      const addPasskey = async (name: string) => {
        await page.getByLabel('名前（任意）').fill(name);
        await page.getByRole('button', { name: 'パスキーを追加', exact: true }).click();
        await expect(passkeys.getByRole('heading', { name, exact: true })).toBeVisible();
      };
      const cancelNextWebAuthn = async () =>
        page.evaluate(() => {
          const credentials = navigator.credentials;
          const original = credentials.get.bind(credentials);
          Object.defineProperty(credentials, 'get', {
            configurable: true,
            value: async () => {
              throw new DOMException('user cancelled', 'NotAllowedError');
            },
          });
          (window as Window & { __restoreCredentialGet?: () => void }).__restoreCredentialGet = () => {
            Object.defineProperty(credentials, 'get', { configurable: true, value: original });
          };
        });
      const restoreWebAuthn = async () =>
        page.evaluate(() => (window as Window & { __restoreCredentialGet?: () => void }).__restoreCredentialGet?.());
      const firstAuthenticator = await newAuthenticator();
      await addPasskey('Console first key');
      await expect(page.getByRole('button', { name: 'Console first keyを削除' })).toBeDisabled();
      await cancelNextWebAuthn();
      const sessionCheckAfterCancelledReauth = page.waitForResponse(
        response => new URL(response.url()).pathname === '/api/auth/codexia/owner-session',
      );
      await page.getByRole('button', { name: 'パスキーで再認証', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('パスキー認証の完了を確認できませんでした。認証状態を再確認してください。');
      expect((await sessionCheckAfterCancelledReauth).status()).toBe(200);
      await expect(current).toBeVisible();
      await restoreWebAuthn();
      const lastPasskeyDenied = await page.evaluate(async () => {
        const list = await fetch('/api/auth/passkey/list-user-passkeys');
        if (!list.ok) throw new Error('Owner Passkeys could not be listed');
        const [key] = (await list.json()) as Array<{ id: string }>;
        if (!key) throw new Error('The first Passkey was not registered');
        const response = await fetch('/api/auth/passkey/delete-passkey', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: key.id }),
        });
        return { status: response.status, code: (await response.json()).code };
      });
      expect(lastPasskeyDenied).toEqual({ status: 403, code: 'OWNER_SECURITY_LAST_PASSKEY' });

      await authenticator.send('WebAuthn.removeVirtualAuthenticator', firstAuthenticator);
      await newAuthenticator();
      await addPasskey('Console second key');
      await page.getByRole('button', { name: 'Console first keyの名前を変更' }).click();
      await page.getByLabel('新しい名前').fill('Console renamed key');
      await page.route(
        `${origin}/api/auth/passkey/update-passkey`,
        async route => {
          // Commit the real mutation server-side, then simulate losing its response.
          expect((await route.fetch()).status()).toBe(200);
          await route.abort('failed');
        },
        { times: 1 },
      );
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await expect(passkeys.getByRole('heading', { name: 'Console renamed key' })).toBeVisible();
      await expect(page.getByRole('alert')).toContainText('操作の応答を確認できませんでした。再取得した一覧で状態を確認してください。');
      await page.getByRole('button', { name: 'Console renamed keyを削除' }).click();
      await page.getByRole('button', { name: '削除する', exact: true }).click({ timeout: 8_000 });
      await expect(passkeys.getByRole('listitem')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Console second keyを削除' })).toBeDisabled();

      await page.getByRole('button', { name: '他のすべてのセッションを終了', exact: true }).click();
      await page.getByRole('button', { name: '他のセッションを終了する', exact: true }).click();
      await expect(sessions.getByRole('listitem')).toHaveCount(1);
      await expect(current).toBeVisible();
      expect((await fetch(`${origin}/api/session`, { headers: { authorization: `Bearer ${iosGrant.accessToken}` } })).status).toBe(200);

      // A verified owner can still manage existing consent when public sign-in discovery is unavailable.
      await page.route(`${origin}/api/auth/codexia/auth-methods`, route => route.fulfill({ status: 503 }));
      await page.getByRole('link', { name: 'アプリ同意', exact: true }).click();
      await expect(page).toHaveURL(/\/console\/consents/u);
      const consents = page.getByRole('list', { name: '保存したアプリ同意' });
      await expect(consents.getByText(authorServer.iosClientId, { exact: true })).toBeVisible();
      const revoke = consents.getByRole('button', { name: '同意を取り消す', exact: true });
      await expect(revoke).toBeVisible();
      let revokeRequests = 0;
      const observeRevoke = (request: import('@playwright/test').Request) => {
        if (new URL(request.url()).pathname === '/api/auth/codexia/owner-security/revoke-consent') revokeRequests += 1;
      };
      page.on('request', observeRevoke);
      await cancelNextWebAuthn();
      await revoke.click();
      await page.getByRole('button', { name: 'パスキーで認証して取り消す', exact: true }).click();
      await expect(page.getByText('パスキー認証はキャンセルされました。同意は取り消していません。', { exact: true })).toBeVisible();
      await expect(consents.getByText(authorServer.iosClientId, { exact: true })).toBeVisible();
      expect(revokeRequests).toBe(0);
      await restoreWebAuthn();
      page.off('request', observeRevoke);
      await revoke.click();
      await page.getByRole('button', { name: 'パスキーで認証して取り消す', exact: true }).click();
      await expect(consents.getByText(authorServer.iosClientId, { exact: true })).toHaveCount(0);
      await expect(page.getByText('同意と発行済みOAuth grantを取り消しました。', { exact: true })).toBeVisible();
      expect((await fetch(`${origin}/api/session`, { headers: { authorization: `Bearer ${iosGrant.accessToken}` } })).status).toBe(401);
    } finally {
      await authenticator.detach();
    }
  },
);
