import type { Page } from '@playwright/test';
import { test as authorTest, createAuthorSession, expect } from './author-oauth-fixture';
import { liveOwnerSessionCookie, seedOwnerSessionCookie } from './author-oauth-server';

/** Restore the fixture owner's HttpOnly Cookie Session without passing credentials through app JavaScript. */
async function openPreparedAuthor(
  page: Page,
  origin: string,
  cookie: string,
  shell: 'desktop',
  destination: URL,
  expectedView = page.getByRole('heading', { name: 'Database workspace' }),
): Promise<void> {
  if (destination.origin !== origin || (destination.pathname !== `/${shell}` && !destination.pathname.startsWith(`/${shell}/`))) {
    throw new Error('Prepared author navigation escaped the fixture shell');
  }
  await seedOwnerSessionCookie(page.context(), origin, cookie);
  const oauthPaths = new Set([
    '/oauth/login',
    '/oauth/consent',
    '/api/auth/oauth2/authorize',
    '/api/auth/oauth2/token',
    '/api/auth/oauth2/consent',
    '/api/auth/sign-in/social',
  ]);
  let browserOAuthRequests = 0;
  const observe = (request: import('@playwright/test').Request) => {
    const url = new URL(request.url());
    if (url.origin === origin && oauthPaths.has(url.pathname)) browserOAuthRequests++;
  };
  page.on('request', observe);
  try {
    const sessionResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/session' && response.ok());
    await page.goto(destination.href, { waitUntil: 'domcontentloaded' });
    await sessionResponse;
    // The navigation may already have released that response body; the same cookie session answers an identical request.
    const value = (await (await page.context().request.get(new URL('/api/session', origin).href)).json()) as { ownerId?: unknown };
    expect(
      typeof value.ownerId === 'string' && value.ownerId.length > 0,
      'Desktop requires stable owner identity from the cookie session',
    ).toBe(true);
    await expect(expectedView).toBeVisible();
    expect(browserOAuthRequests, 'Desktop Cookie Session must not execute browser OAuth').toBe(0);
  } finally {
    page.off('request', observe);
  }
}

/** Explicit opt-in only: normal session reload and reauthentication proofs remain canonical. */
export const preparedAuthorTest = authorTest.extend({
  authorizeAuthor: async ({ authorizeAuthor, page, playwright, authorServer }, use) => {
    const request = await playwright.request.newContext();
    let token: Promise<string> | undefined;
    const iosAccessToken = () => {
      token ??= authorTest.step('CI phase: prepare-test-ios-token', async () => {
        const started = performance.now();
        const value = await authorServer.issueOwnerAccessToken();
        console.log(JSON.stringify({ phase: 'prepared-ios-token', durationMs: Math.round(performance.now() - started) }));
        return value;
      });
      return token;
    };
    try {
      await use(async (shell, targetPage = page, navigation = {}) => {
        if (navigation.continueCurrentPage || process.env.CODEXIA_E2E_COMPAT_FRONTEND_SOURCE) {
          return authorizeAuthor(shell, targetPage, navigation);
        }
        if (!authorServer.preparedAuthorEntries) throw new Error('Prepared Cookie Session entry missing for explicitly opted-in test');
        if (navigation.apiSetupOnly) {
          if (navigation.path || navigation.expectedView) throw new Error('API-only setup cannot request browser navigation');
          return createAuthorSession(request, authorServer.apiOrigin, await iosAccessToken());
        }
        const started = performance.now();
        await authorTest.step('CI phase: prepared-browser-cookie-session', async () =>
          openPreparedAuthor(
            targetPage,
            authorServer.apiOrigin,
            await liveOwnerSessionCookie(authorServer),
            shell,
            new URL(navigation.path ?? `/${shell}/`, authorServer.apiOrigin),
            navigation.expectedView,
          ),
        );
        console.log(
          JSON.stringify({
            phase: 'prepared-author-runtime',
            shell,
            durationMs: Math.round(performance.now() - started),
            browserOAuthRequests: 0,
          }),
        );
        return createAuthorSession(request, authorServer.apiOrigin, await iosAccessToken());
      });
    } finally {
      token = undefined;
      await request.dispose();
    }
  },
});
