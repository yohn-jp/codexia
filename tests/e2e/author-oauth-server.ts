import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, expect, type Locator, type Page } from '@playwright/test';
import { parseDesktopView } from '../../app/src/application/navigation.js';
import { type BetterAuthFixture, startBetterAuthFixture } from '../../packages/api/test/fixtures/better-auth-server.js';
import type { SchemaRoleOptions } from '../../packages/persistence-postgres/src/schema.js';
import { browserServerProfile, hasRestoredBrowserProfile } from './browser-server-profile';

export function workspaceHeading(page: Page): Locator {
  return page.getByRole('heading', { level: 1, name: '作品ワークスペース', exact: true });
}

export function libraryHeading(page: Page): Locator {
  return page.getByRole('heading', { level: 1, name: 'マイライブラリ', exact: true });
}

/** What a signed-in author sees at an address: the manuscript workspace of a work, or the library. */
export function authorView(page: Page, destination: URL): Locator {
  return parseDesktopView(destination.href).view === 'library' ? libraryHeading(page) : workspaceHeading(page);
}

export type Shell = 'desktop';
export interface AuthorNavigation {
  path?: string;
  expectedView?: Locator;
  continueCurrentPage?: boolean;
}
export interface AuthorBrowserFixture extends BetterAuthFixture {
  readonly preparedAuthorEntries: boolean;
  readonly consoleEntryPaths: ReadonlySet<string>;
  readonly startupMs: number;
}

const root = fileURLToPath(new URL('../../', import.meta.url));
const producerAssets = join(root, 'app/dist');

function observePhase(stage: string, started: number, profile: string): void {
  if (process.env.CI !== 'true') return;
  console.log(
    JSON.stringify({
      phase: 'e2e-fixture-timing',
      stage,
      profile,
      shard: process.env.CODEXIA_E2E_SHARD ?? null,
      durationMs: Math.round(performance.now() - started),
    }),
  );
}

// Comparison only: both trees remain unchanged and every fixture still uses
// the normal same-origin Cookie Session build. Never substitute a producer asset based
// on one successful observation; each independently required entry must
// prove configuration and byte equivalence before any reuse is admitted.
function compareAuthorAssets(producer: string, fixture: string, profile: string): void {
  const entries = ['launcher', 'desktop', 'oauth', 'owner-setup'];
  const partition = (file: string) =>
    file.startsWith('console/setup/') ? 'owner-setup' : (['desktop', 'oauth'].find(entry => file.startsWith(`${entry}/`)) ?? 'launcher');
  const inventory = (directory: string) => {
    const files = new Map<string, string>();
    function visit(relative: string): void {
      for (const item of readdirSync(join(directory, relative), { withFileTypes: true })) {
        const file = relative ? `${relative}/${item.name}` : item.name;
        if (item.isDirectory()) visit(file);
        else if (item.isFile())
          files.set(
            file,
            createHash('sha256')
              .update(readFileSync(join(directory, file)))
              .digest('hex'),
          );
        else throw new Error('Nonregular fixture asset');
      }
    }
    visit('');
    return files;
  };
  const a = inventory(producer);
  const b = inventory(fixture);
  const comparison = entries.map(entry => {
    const left = [...a.keys()].filter(file => partition(file) === entry);
    const right = [...b.keys()].filter(file => partition(file) === entry);
    const shared = left.filter(file => b.get(file) === a.get(file)).length;
    return {
      entry,
      producerFiles: left.length,
      fixtureFiles: right.length,
      identicalFiles: shared,
      byteEquivalent: left.length > 0 && left.length === right.length && shared === left.length,
    };
  });
  console.log(
    JSON.stringify({ phase: 'e2e-fixture-asset-equivalence', profile, shard: process.env.CODEXIA_E2E_SHARD ?? null, entries: comparison }),
  );
}

export function buildAuthorBrowserAssets(profile: string, assets: string): void {
  const command = process.execPath;
  const args = ['app/scripts/build-views.mjs'];
  // The CI browser group has already validated the producer receipt and restored the generated clients.
  if (hasRestoredBrowserProfile(profile)) {
    args.push('--prepared');
  }
  const started = performance.now();
  const build = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      // The Better Auth fixture leaves NODE_ENV=test for its lifetime. Vite then bundles
      // React's development build, so browser acceptance and performance probes would not
      // exercise the production bundle the author actually receives.
      NODE_ENV: 'production',
      CODEXIA_PROFILE: profile,
      CODEXIA_VITE_BUILD_OUTPUT_ROOT: assets,
      // Only disposable CI fixture outputs may overlap; release builds stay serialized.
      ...(process.env.CI === 'true' ? { CODEXIA_E2E_PARALLEL_VITE: '1' } : {}),
    },
  });
  if (build.error) throw build.error;
  if (build.status !== 0) throw new Error(`Author browser fixture build failed:\n${build.stdout}\n${build.stderr}`);
  observePhase('vite-build', started, profile);
  if (process.env.CI === 'true' && process.env.CODEXIA_CI_PROFILE_RESTORE === 'success' && process.env.CODEXIA_E2E_COMPARE_ASSETS === '1') {
    const compareStarted = performance.now();
    compareAuthorAssets(producerAssets, assets, profile);
    observePhase('asset-comparison', compareStarted, profile);
  }
}

export async function startAuthorBrowserFixture({
  databaseUrl,
  profile,
  apiPort,
  apiHostname,
  preparedAuthorEntries = false,
  pgschemaContainer,
  optionalModules = true,
}: {
  databaseUrl: string;
  profile: string;
  /** Installed but stopped when false, as for an author who runs without optional modules. */
  optionalModules?: boolean;
  apiPort?: number;
  apiHostname?: 'localhost' | '127.0.0.1';
  preparedAuthorEntries?: boolean;
  pgschemaContainer?: SchemaRoleOptions['pgschemaContainer'];
}): Promise<AuthorBrowserFixture> {
  const fixtureStarted = performance.now();
  const stateDirectory = await mkdtemp(join(tmpdir(), 'codexia-author-browser-'));
  let server: BetterAuthFixture | undefined;
  const close = async () => {
    try {
      await server?.close();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  };
  try {
    // The browser CI group verifies this receipt against the same source, run and profile
    // before launching the shard. Local, comparison and custom builds stay isolated.
    const assetsStarted = performance.now();
    const useProducerAssets =
      hasRestoredBrowserProfile(profile) &&
      process.env.CODEXIA_PROFILE === profile &&
      existsSync(process.env.CODEXIA_CI_PROFILE_RECEIPT ?? '') &&
      process.env.CODEXIA_E2E_COMPARE_ASSETS !== '1' &&
      process.env.CODEXIA_PERF_UNMINIFIED !== '1' &&
      !process.env.CODEXIA_BROWSER_MODULE_PROFILE_PATH &&
      !process.env.CODEXIA_VITE_BUILD_OUTPUT_ROOT;
    const assets = useProducerAssets ? producerAssets : join(stateDirectory, 'assets');
    if (useProducerAssets) observePhase('profile-assets-reuse', assetsStarted, profile);
    const started = performance.now();
    let desktopConnectSrc: string | undefined;
    if (profile === 'full') {
      // The Full local fixture serves Desktop from the API, not from the Edge.
      const headers = await readFile(new URL('../../edge/frontend/static/_headers', import.meta.url), 'utf8');
      const desktop = headers.match(/^\/desktop\*\r?\n((?:[ \t].+\r?\n)*)/mu)?.[1];
      desktopConnectSrc = desktop?.match(/;\s*(connect-src[ \t][^;\r\n]+)/u)?.[1];
      if (!desktopConnectSrc) throw new Error('Desktop connect-src is missing from the frontend headers');
    }
    const redirects = await readFile(new URL('../../edge/frontend/static/_redirects', import.meta.url), 'utf8');
    const consoleEntryPaths = new Set(
      redirects.split('\n').flatMap(line => {
        const [source, destination, status] = line.trim().split(/\s+/u);
        return (source === '/console' || source?.startsWith('/console/')) && destination === '/desktop/index.html' && status === '200'
          ? [source]
          : [];
      }),
    );
    server = await startBetterAuthFixture({
      databaseUrl,
      staticDirectory: assets,
      ...(apiPort === undefined ? {} : { apiPort }),
      ...(apiHostname === undefined ? {} : { apiHostname }),
      usePostgresPersistence: true,
      consoleEntryPaths,
      ...(desktopConnectSrc ? { desktopConnectSrc, enableLocalInferenceUpgrade: true } : {}),
      ...(pgschemaContainer ? { pgschemaContainer } : {}),
      appProfile: await browserServerProfile(profile, join(stateDirectory, 'module-cache'), optionalModules),
    });
    observePhase('api-db-auth-bootstrap', started, profile);
    if (!useProducerAssets) buildAuthorBrowserAssets(profile, assets);
    return { ...server, close, preparedAuthorEntries, consoleEntryPaths, startupMs: Math.round(performance.now() - fixtureStarted) };
  } catch (error) {
    await close();
    throw error;
  }
}

function sessionCookies(
  origin: string,
  header: string,
): Array<{ name: string; value: string; url: string; httpOnly: true; sameSite: 'Lax' }> {
  // The fixture provides the browser cookie jar header: every pair (state and session token) is part of the owner session.
  const cookies = header
    .split(';')
    .map(pair => pair.trim())
    .filter(Boolean)
    .map(pair => {
      const separator = pair.indexOf('=');
      if (separator < 1) throw new Error('The fixture provided an invalid owner session cookie');
      return {
        name: pair.slice(0, separator),
        value: pair.slice(separator + 1),
        url: origin,
        httpOnly: true as const,
        sameSite: 'Lax' as const,
      };
    });
  if (!cookies.some(cookie => cookie.name.endsWith('session_token')))
    throw new Error('The fixture did not provide an owner session cookie');
  return cookies;
}

/** Minimal owner-session fixture for a server running in another process: only its origin and cookie jar are known. */
export function ownerSessionFixture(apiOrigin: string, cookie: string): BetterAuthFixture {
  const unavailable = async (): Promise<never> => {
    throw new Error('The owner session of a remote benchmark fixture cannot be renewed');
  };
  return {
    apiOrigin,
    ownerSessionCookie: () => cookie,
    createFreshOwnerSession: unavailable,
  } as unknown as BetterAuthFixture;
}

/** The fixture owner's cookie jar, renewed when an earlier test ended its server-side session (for example by logging out). */
export async function liveOwnerSessionCookie(server: BetterAuthFixture): Promise<string> {
  const probe = await fetch(new URL('/api/session', server.apiOrigin), { headers: { cookie: server.ownerSessionCookie() } });
  await probe.arrayBuffer();
  if (probe.status === 200) return server.ownerSessionCookie();
  if (probe.status !== 401) throw new Error(`Unexpected owner session probe status ${probe.status}`);
  return server.createFreshOwnerSession();
}

export async function seedOwnerSessionCookie(context: BrowserContext, origin: string, header: string): Promise<void> {
  await context.addCookies(sessionCookies(origin, header));
}

// Classify observed requests without retaining query strings, codes, tokens, headers or project IDs.
const observedAuthContexts = new WeakSet<ReturnType<Page['context']>>();

export async function signInAuthorBrowser(
  page: Page,
  server: BetterAuthFixture,
  shell: Shell,
  navigation: AuthorNavigation = {},
): Promise<void> {
  const origin = server.apiOrigin;
  const destination = new URL(navigation.continueCurrentPage ? page.url() : (navigation.path ?? `/${shell}/`), origin);
  if (destination.origin !== origin || (destination.pathname !== `/${shell}` && !destination.pathname.startsWith(`/${shell}/`))) {
    throw new Error(`Author sign-in requires a ${shell} route on the fixture origin`);
  }
  const context = page.context();
  await seedOwnerSessionCookie(context, origin, await liveOwnerSessionCookie(server));
  const firstContextAuth = !observedAuthContexts.has(context);
  observedAuthContexts.add(context);
  const started = performance.now();
  const phases: Record<string, number> = {};
  const requests: Record<string, { count: number; durationMs: number }> = {};
  const now = () => Math.round(performance.now() - started);
  let outcome = 'failed';
  const observe = (request: import('@playwright/test').Request) => {
    const url = new URL(request.url());
    const type = request.resourceType();
    const key =
      url.origin !== origin
        ? 'external'
        : url.pathname.includes('/.well-known/')
          ? 'discovery'
          : url.pathname === '/api/auth/oauth2/token'
            ? 'token-exchange'
            : url.pathname.startsWith('/api/auth/oauth2/') || url.pathname === '/api/auth/sign-in/sso'
              ? 'oauth-api'
              : url.pathname.startsWith('/api/auth/')
                ? 'auth-api'
                : url.pathname === '/api/version'
                  ? 'version'
                  : url.pathname === '/api/session'
                    ? 'session'
                    : url.pathname.startsWith('/api/')
                      ? 'data-api'
                      : type === 'document'
                        ? 'document'
                        : type === 'script'
                          ? 'script'
                          : 'other';
    let row = requests[key];
    if (!row) {
      row = { count: 0, durationMs: 0 };
      requests[key] = row;
    }
    row.count++;
    row.durationMs += Math.max(0, Math.round(request.timing().responseEnd));
  };
  page.on('requestfinished', observe);
  try {
    phases.navigation = now();
    const expectedView = navigation.expectedView ?? authorView(page, destination);
    const sessionResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/session' && response.ok());
    if (navigation.continueCurrentPage) await page.reload();
    else await page.goto(destination.href);
    await sessionResponse;
    // The navigation may already have released the response body; the same cookie session answers an identical request.
    const body = (await (await context.request.get(new URL('/api/session', origin).href)).json()) as { userId?: unknown };
    if (typeof body.userId !== 'string' || !body.userId) throw new Error('The Cookie Session did not return a stable owner identity');
    phases.workspaceReady = now();
    await expect(expectedView).toBeVisible();
    if (requests['token-exchange']?.count) throw new Error('Desktop Cookie Session unexpectedly exchanged a browser OAuth token');
    if (requests.discovery?.count) throw new Error('Desktop Cookie Session unexpectedly used OAuth discovery');
    if (requests['oauth-api']?.count) throw new Error('Desktop Cookie Session unexpectedly called a browser OAuth API');
    outcome = 'passed';
  } finally {
    page.off('requestfinished', observe);
    if (process.env.CI === 'true')
      console.log(
        JSON.stringify({
          phase: 'browser-auth-detail',
          shell,
          firstContextAuth,
          continueCurrentPage: Boolean(navigation.continueCurrentPage),
          outcome,
          durationMs: now(),
          phases,
          requests,
        }),
      );
  }
}
