import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page } from '@playwright/test';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { type AuthorizeAuthor, type AuthorSession, expect, test } from './author-oauth-fixture';
import { createOAuthWritingFixture, expectServerSaved, manuscriptEditor, writingFixturePath } from './postgres-fixture';

async function stopBrowserProcess(child: ChildProcess): Promise<void> {
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;
  if (hasExited()) return;

  const waitForExit = (timeoutMs: number) =>
    new Promise<boolean>(resolveExit => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (exited: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        child.removeListener('exit', onExit);
        resolveExit(exited);
      };
      const onExit = () => finish(true);
      child.once('exit', onExit);
      timer = setTimeout(() => finish(false), timeoutMs);
      if (hasExited()) finish(true);
    });

  const gracefulExit = waitForExit(2_000);
  child.kill('SIGTERM');
  if (await gracefulExit) return;

  const forcedExit = waitForExit(2_000);
  child.kill('SIGKILL');
  if (!(await forcedExit)) throw new Error('Native Chromium did not exit after SIGKILL');
}

async function createNativeHeadfulContext(width: number): Promise<{
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}> {
  // A headful case needs the full Chromium; the headless shell cannot hide a tab.
  const executable = process.env.CODEXIA_E2E_NATIVE_CHROMIUM ?? process.env.CODEXIA_E2E_CHROMIUM ?? chromium.executablePath();
  const profile = await mkdtemp(join(tmpdir(), 'codexia-native-chromium-'));
  const child = spawn(
    executable,
    [
      '--no-sandbox',
      '--no-first-run',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      'about:blank',
    ],
    { env: process.env, stdio: 'ignore' },
  );
  let browser: Browser | null = null;
  let spawnError: Error | null = null;
  child.once('error', error => {
    spawnError = error;
  });

  try {
    let port = 0;
    await expect
      .poll(
        async () => {
          if (spawnError) throw spawnError;
          if (child.exitCode !== null || child.signalCode !== null) throw new Error('Native Chromium exited before CDP was ready');
          try {
            // Chromium owns the ephemeral port, avoiding a release/rebind race.
            const [portLine] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
            const candidate = Number(portLine);
            if (!Number.isInteger(candidate) || candidate < 1 || candidate > 65_535) return false;
            const response = await fetch(`http://127.0.0.1:${candidate}/json/version`, { signal: AbortSignal.timeout(1_000) });
            if (!response.ok) return false;
            port = candidate;
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 10_000, message: 'Native Chromium CDP endpoint readiness' },
      )
      .toBe(true);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
    const context = browser.contexts()[0];
    if (!context) throw new Error('Native Chromium did not expose its default browser context');
    const page = context.pages()[0] ?? (await context.newPage());
    await page.setViewportSize({ width, height: 900 });
    return {
      browser,
      context,
      page,
      close: async () => {
        await browser?.close().catch(() => undefined);
        await stopBrowserProcess(child);
        await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      },
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    await stopBrowserProcess(child);
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    throw error;
  }
}

function requireNativeVisibilityCoverage(): void {
  const missing = [
    process.env.CODEXIA_E2E_NATIVE_VISIBILITY === '1' ? '' : 'CODEXIA_E2E_NATIVE_VISIBILITY=1',
    process.env.DISPLAY ? '' : 'DISPLAY',
  ].filter(Boolean);
  if (missing.length === 0) return;
  // CI provides a virtual display (verify-profile.yml); a missing prerequisite there is a broken lane, not an unchecked case.
  if (process.env.CI === 'true') throw new Error(`Native visibility coverage is required in CI; missing ${missing.join(', ')}`);
  test.info().annotations.push({
    type: 'c39-natural-visibility',
    description: `NOT_CHECKED: native headful coverage requires ${missing.join(', ')}.`,
  });
  // This is explicitly NOT_CHECKED when the separate headful host prerequisites are absent.
  // biome-ignore lint/suspicious/noSkippedTests: the synthetic browser lane cannot prove native headful visibility.
  test.skip(true, 'NOT_CHECKED: native headful visibility environment is not configured.');
}

async function activity(author: AuthorSession, projectId: string) {
  const response = await author.fetch(`/api/projects/${projectId}/recent-activity`);
  expect(response.ok()).toBe(true);
  return response.json() as Promise<{
    items: Array<{
      sceneId: string;
      baseRevisionId?: string;
      sentenceOffset: number | null;
      pageIndex?: number | null;
      deviceType: string;
      updatedAt: string;
    }>;
  }>;
}
async function remotePosition(
  author: AuthorSession,
  projectId: string,
  sceneId: string,
  sentenceOffset = 2,
  pageIndex = 2,
  deviceType = 'mobile',
  baseRevisionId?: string,
) {
  const response = await author.fetch(`/api/projects/${projectId}/recent-activity`, {
    method: 'PUT',
    headers: { Origin: author.origin },
    data: { sceneId, sentenceOffset, pageIndex, deviceType, baseRevisionId },
  });
  expect(response.ok()).toBe(true);
}
const originalMarkdown = '最初の本文。\n次の文章です。';

async function longFixture(authorizeAuthor: AuthorizeAuthor, page: Page) {
  return createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    undefined,
    '読書位置を別の端末へ引き継ぐための文章です。\n\n'.repeat(100),
  );
}
async function nativeFixture() {
  requireNativeVisibilityCoverage();
  return createNativeHeadfulContext(1280);
}

async function openContinuePanel(page: Page) {
  const disclosure = page.locator('.pg-library-continue');
  if (!(await disclosure.evaluate((element: HTMLDetailsElement) => element.open))) {
    await disclosure.locator('summary').click();
  }
  return page.getByRole('region', { name: '続きから' });
}

for (const kind of ['writing', 'stale writing', 'legacy writing', 'reading', 'superseded reading'] as const) {
  test(`a delayed scene handles the chosen remote ${kind} position`, async ({ page, authorizeAuthor }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const { project, scene, second, author } = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      undefined,
      originalMarkdown,
    );
    const path = `/api/v1/persistence/projects/${project.id}/documents/${second.id}`;
    const read = await author.fetch(path);
    expect(read.ok()).toBe(true);
    const { revision } = (await read.json()) as { revision: { id: string; markdown: string } };
    const prefix = '第一文です。第二文です。';
    const body = `${prefix}第三文の始めです。\n\n${'続きの原稿を読書ページへ表示します。\n\n'.repeat(120)}`;
    const patched = await author.fetch(path, {
      method: 'PATCH',
      headers: { Origin: author.origin, 'Idempotency-Key': randomUUID(), 'X-Client-Id': 'handoff-fixture' },
      data: {
        baseRevisionId: revision.id,
        changes: [{ fromUtf16: 0, toUtf16: revision.markdown.length, insert: body }],
        resultingSha256: createHash('sha256').update(body).digest('hex'),
      },
    });
    expect(patched.ok()).toBe(true);
    const current = await author.fetch(path);
    expect(current.ok()).toBe(true);
    const saved = (await current.json()) as { revision: { id: string } };
    const baseRevisionId = kind === 'stale writing' ? revision.id : kind === 'legacy writing' ? undefined : saved.revision.id;
    await remotePosition(author, project.id, second.id, 3, 2, 'mobile', baseRevisionId);
    await page.reload();
    await authorizeAuthor('desktop', page, { continueCurrentPage: true });
    await expect(manuscriptEditor(page)).toBeVisible();

    let releaseLoad!: () => void;
    const loadGate = new Promise<void>(resolve => {
      releaseLoad = resolve;
    });
    let observeLoad!: () => void;
    const loadStarted = new Promise<void>(resolve => {
      observeLoad = resolve;
    });
    await page.route(
      url => url.pathname === path,
      async route => {
        observeLoad();
        await loadGate;
        await route.continue();
      },
    );
    const panel = await openContinuePanel(page);
    const candidate = panel.locator('p').filter({ hasText: second.title });
    const previousScene = page.locator(`.pg-outline-item[data-document-id="${scene.id}"] .pg-outline-document`);
    const originalUrl = page.url();
    const response = page.waitForResponse(item => new URL(item.url()).pathname === path && item.request().method() === 'GET');
    try {
      const resumeAction = candidate.getByRole('button', {
        name: kind.endsWith('writing') ? '続きを書く' : persistenceLabels.readDocument,
      });
      await expect(resumeAction).toHaveAccessibleDescription(second.title);
      await resumeAction.click();
      await loadStarted;
      await expect(manuscriptEditor(page)).toHaveCount(0);
      await expect(page.locator('.scene-reading')).toHaveCount(0);
      await expect(previousScene).toHaveAttribute('aria-current', 'page');
      await expect(page).toHaveURL(originalUrl);
      if (kind === 'superseded reading') {
        await previousScene.click();
      }
    } finally {
      releaseLoad();
    }
    expect((await response).ok()).toBe(true);
    if (kind === 'superseded reading') {
      await expect(page).toHaveURL(new RegExp(`/scenes/${scene.id}(?:\\?|$)`));
      await expect(manuscriptEditor(page)).toContainText('最初の本文。');
      await expect(page.locator('.scene-reading')).toHaveCount(0);
      return;
    }
    await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
    if (kind === 'reading') {
      const reader = page.getByRole('region', { name: persistenceLabels.manuscriptReading });
      await expect(reader).toBeVisible();
      await expect(reader).toContainText(prefix);
    } else {
      if (kind !== 'writing') await expect(page.getByText('原稿が変わったため、再開位置を復元できません。')).toBeVisible();
      await expect
        .poll(() =>
          manuscriptEditor(page).evaluate(element => {
            const content = element as HTMLElement & { cmTile?: { root: { view: { state: { selection: { main: { head: number } } } } } } };
            return content.cmTile?.root.view.state.selection.main.head;
          }),
        )
        .toBe(kind === 'writing' ? prefix.length : 0);
    }
  });
}

test('recent activity hands off only positions and Revision IDs across devices, projects, and API restart', async ({
  browser,
  page,
  authorizeAuthor,
  authorServer,
}) => {
  const f = await longFixture(authorizeAuthor, page);
  const { author } = f;
  const writes: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && request.url().endsWith('/recent-activity')) writes.push(request.postDataJSON());
  });
  await manuscriptEditor(page).press('Control+End');
  await expect
    .poll(async () =>
      (await activity(author, f.project.id)).items.some(item => item.sceneId === f.scene.id && typeof item.sentenceOffset === 'number'),
    )
    .toBe(true);
  expect(writes.some(write => typeof write.baseRevisionId === 'string')).toBe(true);
  for (const write of writes)
    expect(Object.keys(write).every(key => ['sceneId', 'sentenceOffset', 'pageIndex', 'deviceType', 'baseRevisionId'].includes(key))).toBe(
      true,
    );
  // The autosave names the Revision of the reported caret without another action of the author.
  const added = '追記の文です。';
  await manuscriptEditor(page).pressSequentially(added);
  await expectServerSaved(page);
  await expect
    .poll(async () => {
      const response = await author.fetch(`/api/v1/persistence/projects/${f.project.id}/documents/${f.scene.id}`);
      const { revision } = (await response.json()) as { revision: { id: string; markdown: string } };
      const item = (await activity(author, f.project.id)).items.find(entry => entry.sceneId === f.scene.id);
      return revision.markdown.endsWith(added) && item?.baseRevisionId === revision.id;
    })
    .toBe(true);
  const resumeContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const resumePage = await resumeContext.newPage();
  try {
    await authorizeAuthor('desktop', resumePage, { path: writingFixturePath('desktop', f.project, f.scene) });
    await expect(manuscriptEditor(resumePage)).toContainText('読書位置');
    const panel = await openContinuePanel(resumePage);
    await panel.getByRole('button', { name: '続きを書く' }).click();
    // The author left the caret at the end of the manuscript; an unrestored position stays at its start.
    await expect
      .poll(() =>
        manuscriptEditor(resumePage).evaluate(element => {
          const content = element as HTMLElement & {
            cmTile?: { root: { view: { state: { doc: { length: number }; selection: { main: { head: number } } } } } };
          };
          const state = content.cmTile?.root.view.state;
          return state ? state.doc.length - state.selection.main.head : null;
        }),
      )
      .toBe(0);
    await expect(resumePage.getByText('原稿が変わったため、再開位置を復元できません。')).toBeHidden();
  } finally {
    await resumeContext.close();
  }
  await remotePosition(author, f.project.id, f.scene.id);
  const secondContext = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const secondPage = await secondContext.newPage();
  try {
    const secondAuthor = await authorizeAuthor('desktop', secondPage, { path: writingFixturePath('desktop', f.project, f.scene) });
    await expect(manuscriptEditor(secondPage)).toContainText('読書位置');
    const before = await activity(secondAuthor, f.project.id);
    expect(before.items.some(item => item.deviceType === 'mobile' && item.pageIndex === 2)).toBe(true);
    const another = await author.fetch('/api/v1/persistence/projects', {
      method: 'POST',
      headers: { Origin: author.origin },
      data: { title: `Isolated cursor ${crypto.randomUUID()}` },
    });
    expect(another.status()).toBe(201);
    const { project } = await another.json();
    expect((await activity(author, project.id)).items).toEqual([]);
    await authorServer.restartApi();
    await page.reload();
    await authorizeAuthor('desktop', page, { continueCurrentPage: true });
    expect((await activity(author, f.project.id)).items.some(item => item.sceneId === f.scene.id && item.deviceType === 'mobile')).toBe(
      true,
    );
    const anonymous = await browser.newContext();
    try {
      const denial = await anonymous.request.get(`${author.origin}/api/projects/${f.project.id}/recent-activity`);
      expect(denial.status()).toBe(401);
    } finally {
      await anonymous.close();
    }
  } finally {
    await secondContext.close();
  }
});

test('recent activity polling pauses while naturally hidden and resumes when visible', async ({ authorizeAuthor }) => {
  const native = await nativeFixture();
  const { page, context } = native;
  let background: Page | undefined;
  try {
    const f = await longFixture(authorizeAuthor, page);
    const { author } = f;
    let requests = 0;
    page.on('request', request => {
      if (request.method() === 'GET' && request.url().endsWith('/recent-activity')) requests += 1;
    });
    const now = new Date();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(now.getTime() + 5_000));
    await page.reload();
    await authorizeAuthor('desktop', page, { continueCurrentPage: true });
    await expect.poll(() => requests).toBeGreaterThan(0);
    const panel = await openContinuePanel(page);
    background = await context.newPage();
    await background.goto('about:blank');
    await background.bringToFront();
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('hidden');
    const hidden = requests;
    // Exercise the polling deadline even if Chromium throttles hidden timers.
    await page.clock.fastForward(15_500);
    expect(requests).toBe(hidden);
    await remotePosition(author, f.project.id, f.scene.id);
    await page.bringToFront();
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('visible');
    await expect.poll(() => requests).toBeGreaterThan(hidden);
    await expect(panel.getByText(/スマホでたった今まで編集していました/u)).toBeVisible();
    const visible = requests;
    await page.clock.fastForward(15_500);
    await expect.poll(() => requests).toBe(visible + 1);
  } finally {
    await background?.close();
    await native.close();
  }
});

test('recent activity ignores a refresh response invalidated by natural hide', async ({ authorizeAuthor }) => {
  const native = await nativeFixture();
  const { page, context } = native;
  let background: Page | undefined;
  let release!: () => void;
  try {
    const f = await longFixture(authorizeAuthor, page);
    const { author } = f;
    const path = `/api/projects/${f.project.id}/recent-activity`;
    await remotePosition(author, f.project.id, f.scene.id);
    const panel = await openContinuePanel(page);
    background = await context.newPage();
    await background.goto('about:blank');
    await background.bringToFront();
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('hidden');

    let started!: () => void;
    const pending = new Promise<void>(resolve => {
      started = resolve;
    });
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let first = true;
    await page.route(
      url => url.pathname === path,
      async route => {
        if (route.request().method() !== 'GET' || !first) return route.continue();
        first = false;
        started();
        await held;
        await route.fulfill({
          headers: { 'x-test-activity': 'stale' },
          json: {
            items: [
              { sceneId: f.second.id, sentenceOffset: 3, pageIndex: null, deviceType: 'mobile', updatedAt: new Date().toISOString() },
            ],
          },
        });
      },
    );
    // Start the held refresh on the established scene binding. The first GET
    // during a reload may be aborted when the outline selects the document.
    await page.bringToFront();
    await pending;
    await expect(manuscriptEditor(page)).toBeVisible();
    await expect(panel).not.toContainText(f.second.title);
    await panel.evaluate((element, staleTitle) => {
      const recordStaleEntry = () => {
        if (element.textContent?.includes(staleTitle)) element.setAttribute('data-observed-stale-entry', 'true');
      };
      const observer = new MutationObserver(recordStaleEntry);
      observer.observe(element, { childList: true, subtree: true, characterData: true });
      recordStaleEntry();
    }, f.second.title);

    await background.bringToFront();
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('hidden');
    const staleResponse = page.waitForResponse(response => response.headers()['x-test-activity'] === 'stale');
    release();
    expect(await (await staleResponse).finished()).toBeNull();

    const freshResponse = page.waitForResponse(
      response => new URL(response.url()).pathname === path && response.request().method() === 'GET',
    );
    await page.bringToFront();
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('visible');
    expect((await freshResponse).ok()).toBe(true);
    await expect(panel).toContainText(f.scene.title);
    await expect(panel).not.toHaveAttribute('data-observed-stale-entry', 'true');
    await expect(manuscriptEditor(page)).toContainText('読書位置');
  } finally {
    release?.();
    await background?.close();
    await native.close();
  }
});

test('Desktop keeps its device identity across resize without writing a reading page', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const f = await longFixture(authorizeAuthor, page);
  await remotePosition(f.author, f.project.id, f.scene.id);
  const phonePosition = (await activity(f.author, f.project.id)).items.find(candidate => candidate.deviceType === 'mobile');
  expect(phonePosition).toMatchObject({ sceneId: f.scene.id, pageIndex: 2 });
  await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
  await expect(page.getByRole('region', { name: persistenceLabels.manuscriptReading })).toBeVisible();
  // Mobile Web paging is retired: the reader has no page controls and writes no Desktop page position.
  await expect(page.getByRole('button', { name: '次のページ' })).toHaveCount(0);
  expect(
    (await activity(f.author, f.project.id)).items.find(candidate => candidate.deviceType === 'desktop' && candidate.sceneId === f.scene.id)
      ?.pageIndex ?? null,
  ).toBeNull();

  await page.setViewportSize({ width: 1280, height: 900 });
  const secondDocument = page.locator(
    `.pg-document-list .pg-outline-item[data-document-id="${f.second.id}"] > .pg-outline-row > .pg-outline-document`,
  );
  await secondDocument.focus();
  await secondDocument.press('Enter');
  await expect(secondDocument).toHaveAttribute('aria-current', 'page');
  await expect(manuscriptEditor(page)).toBeVisible();
  await manuscriptEditor(page).press('Control+End');
  await expect
    .poll(async () => {
      const item = (await activity(f.author, f.project.id)).items.find(candidate => candidate.deviceType === 'desktop');
      return item?.sceneId === f.second.id ? item.pageIndex : 'pending';
    })
    .toBeNull();
  expect((await activity(f.author, f.project.id)).items.find(candidate => candidate.deviceType === 'mobile')).toEqual(phonePosition);

  const panel = await openContinuePanel(page);
  const secondCandidate = panel.locator('p').filter({ hasText: f.second.title });
  await expect(secondCandidate).toBeVisible();
  await expect(secondCandidate.getByRole('button', { name: '続きを書く' })).toBeVisible();
  await expect(secondCandidate.getByRole('button', { name: persistenceLabels.readDocument })).toHaveCount(0);
});

test('recent activity ignores a delayed response for a document that is no longer selected', async ({ page, authorizeAuthor }) => {
  const f = await longFixture(authorizeAuthor, page);
  const activityPath = `/api/projects/${f.project.id}/recent-activity`;
  await remotePosition(f.author, f.project.id, f.scene.id, 12, 12, 'desktop');

  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let signalStarted!: () => void;
  const started = new Promise<void>(resolve => {
    signalStarted = resolve;
  });
  await page.route(`**${activityPath}`, async route => {
    if (route.request().method() !== 'PUT' || route.request().postDataJSON().sceneId !== f.scene.id) return route.continue();
    const response = await route.fetch();
    signalStarted();
    await held;
    await route.fulfill({ response });
  });

  try {
    await manuscriptEditor(page).press('Control+End');
    await started;
    await remotePosition(f.author, f.project.id, f.second.id, 4, 4, 'desktop');

    const currentSnapshot = page.waitForResponse(
      response => new URL(response.url()).pathname === activityPath && response.request().method() === 'GET',
    );
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    expect((await currentSnapshot).ok()).toBe(true);

    const panel = await openContinuePanel(page);
    const secondCandidate = panel.locator('p').filter({ hasText: f.second.title });
    await expect(secondCandidate).toBeVisible();
    await expect(secondCandidate.getByRole('button', { name: persistenceLabels.readDocument })).toBeVisible();
    await page.locator(`.pg-outline-item[data-document-id="${f.second.id}"] .pg-outline-document`).click();
    await expect(page.getByRole('heading', { name: f.second.title, exact: true })).toBeVisible();

    const delayedWrite = page.waitForResponse(
      response =>
        new URL(response.url()).pathname === activityPath &&
        response.request().method() === 'PUT' &&
        response.request().postDataJSON().sceneId === f.scene.id,
    );
    release();
    expect((await delayedWrite).ok()).toBe(true);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    await expect(secondCandidate).toBeVisible();
    await expect(secondCandidate.getByRole('button', { name: persistenceLabels.readDocument })).toBeVisible();
    await expect
      .poll(async () => {
        const item = (await activity(f.author, f.project.id)).items.find(candidate => candidate.deviceType === 'desktop');
        return item?.sceneId;
      })
      .toBe(f.second.id);
  } finally {
    release();
    await page.unroute(`**${activityPath}`);
  }
});

test('recent activity ignores a delayed write response from an earlier visit to the same document', async ({ page, authorizeAuthor }) => {
  const f = await longFixture(authorizeAuthor, page);
  const activityPath = `/api/projects/${f.project.id}/recent-activity`;
  const panel = await openContinuePanel(page);

  const editor = manuscriptEditor(page);
  await editor.press('Control+End');
  await expect
    .poll(async () =>
      (await activity(f.author, f.project.id)).items.some(
        item => item.sceneId === f.scene.id && item.deviceType === 'desktop' && (item.sentenceOffset ?? 0) > 1,
      ),
    )
    .toBe(true);

  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let responseHeld = false;
  let laterWrites = 0;
  let delivery: Promise<void> | undefined;
  await page.route(`**${activityPath}`, route => {
    const request = route.request();
    if (request.method() !== 'PUT') return route.continue();
    if (delivery) {
      laterWrites += 1;
      return route.continue();
    }
    const position = request.postDataJSON();
    if (position.sceneId !== f.scene.id || position.sentenceOffset !== 1) return route.continue();
    delivery = route.fetch().then(async response => {
      responseHeld = true;
      await held;
      await route.fulfill({ response });
    });
    return delivery;
  });

  try {
    await editor.press('Control+Home');
    await expect.poll(() => responseHeld).toBe(true);
    await remotePosition(f.author, f.project.id, f.second.id, 4, 4, 'desktop');

    const secondCandidate = panel
      .locator('p')
      .filter({ hasText: f.second.title })
      .getByRole('button', { name: persistenceLabels.readDocument });
    await page.locator(`.pg-outline-item[data-document-id="${f.second.id}"] > .pg-outline-row > .pg-outline-document`).click();
    await expect(page).toHaveURL(f.author.origin + writingFixturePath('desktop', f.project, f.second));
    await expect(page.getByRole('heading', { name: f.second.title, exact: true })).toBeVisible();
    await expect(secondCandidate).toBeVisible();

    // Traverse the real browser history after B's editor and resume snapshot
    // have loaded. The same workspace must receive A's held response.
    expect(await page.goBack()).toBeNull();
    await expect(page).toHaveURL(f.author.origin + writingFixturePath('desktop', f.project, f.scene));
    await expect(page.getByRole('heading', { name: f.scene.title, exact: true })).toBeVisible();
    await expect(secondCandidate).toBeVisible();
    // A newer browser PUT would independently supersede the held response.
    expect(laterWrites).toBe(0);

    const delayedWrite = page.waitForResponse(
      response =>
        new URL(response.url()).pathname === activityPath &&
        response.request().method() === 'PUT' &&
        response.request().postDataJSON().sceneId === f.scene.id &&
        response.request().postDataJSON().sentenceOffset === 1,
    );
    release();
    const response = await delayedWrite;
    expect(response.ok()).toBe(true);
    expect(await response.json()).toMatchObject({ items: [{ sceneId: f.scene.id, sentenceOffset: 1, deviceType: 'desktop' }] });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await secondCandidate.isVisible()).toBe(true);
    expect(laterWrites).toBe(0);
  } finally {
    release();
    try {
      await delivery;
    } finally {
      await page.unroute(`**${activityPath}`);
    }
  }
});

test('an older refresh failure does not override a successful current refresh', async ({ page, authorizeAuthor }) => {
  const f = await longFixture(authorizeAuthor, page);
  const activityPath = `/api/projects/${f.project.id}/recent-activity`;
  const panel = await openContinuePanel(page);

  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let refreshHeld = false;
  await page.route(`**${activityPath}`, async route => {
    if (refreshHeld || route.request().method() !== 'GET') return route.continue();
    refreshHeld = true;
    await held;
    await route.fulfill({ status: 500, json: { error: 'delayed refresh failure' } });
  });

  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const refreshResponse = (status: number) =>
    page.waitForResponse(
      response =>
        new URL(response.url()).pathname === activityPath && response.request().method() === 'GET' && response.status() === status,
    );
  try {
    await refresh();
    await expect.poll(() => refreshHeld).toBe(true);
    await remotePosition(f.author, f.project.id, f.second.id, 4, 4, 'desktop');

    const current = refreshResponse(200);
    await refresh();
    await current;
    await expect(
      panel.locator('p').filter({ hasText: f.second.title }).getByRole('button', { name: persistenceLabels.readDocument }),
    ).toBeVisible();

    const outdated = refreshResponse(500);
    release();
    await outdated;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(panel.getByText('再開位置を同期できません:', { exact: false })).toHaveCount(0);
  } finally {
    release();
    await page.unroute(`**${activityPath}`);
  }
});

test('recent activity coalesces repeated positions and records 50 input reports', async ({ page, authorizeAuthor }) => {
  const f = await longFixture(authorizeAuthor, page);
  const { author } = f;
  const initialTime = Date.now();
  await page.clock.install({ time: initialTime });
  await page.clock.pauseAt(initialTime + 60_000);
  const writes: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && request.url().endsWith('/recent-activity')) writes.push(request.postDataJSON());
  });
  const editor = manuscriptEditor(page);
  await editor.press('Control+End');
  await page.clock.runFor(5_000);
  await expect.poll(() => writes.length, { timeout: 6_000 }).toBeGreaterThan(0);
  const count = writes.length;
  await page.locator('.cm-scroller').evaluate(element => {
    for (let n = 0; n < 50; n += 1) element.dispatchEvent(new Event('scroll'));
  });
  await page.clock.runFor(5_000);
  await expect.poll(() => writes.length, { timeout: 6_000 }).toBe(count + 1);
  expect(writes.at(-1)).toEqual(writes.at(-2));
  const inputCount = writes.length;
  await editor.press('End');
  await page.keyboard.type('x'.repeat(50), { delay: 0 });
  await page.clock.runFor(5_000);
  await expect.poll(() => writes.length, { timeout: 6_000 }).toBe(inputCount + 1);
  expect((await activity(author, f.project.id)).items.some(item => item.sceneId === f.scene.id)).toBe(true);
});

for (const departure of [false, true]) {
  test(`recent activity rejects reversed PUT delivery${departure ? ' during pagehide keepalive' : ''}`, async ({
    browser,
    page,
    playwright,
    authorizeAuthor,
  }) => {
    const f = await longFixture(authorizeAuthor, page);
    const { author } = f;
    const readDeliveredActivity = async (session: AuthorSession) => {
      // The stored-state oracle is independent of the idle lifetime of the fixture proxy's previous connection.
      const request = await playwright.request.newContext();
      try {
        return await activity(session.withRequestContext(request), f.project.id);
      } finally {
        await request.dispose();
      }
    };
    const editor = manuscriptEditor(page);
    await editor.press('Control+End');
    await expect
      .poll(async () =>
        (await activity(author, f.project.id)).items.some(
          item => item.sceneId === f.scene.id && item.deviceType === 'desktop' && (item.sentenceOffset ?? 0) > 1,
        ),
      )
      .toBe(true);
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const sent: Array<{ sceneId: string; sentenceOffset: number | null; deviceType: string }> = [];
    const url = `**/api/projects/${f.project.id}/recent-activity`;
    await page.route(url, async route => {
      if (route.request().method() !== 'PUT') return route.continue();
      sent.push(route.request().postDataJSON());
      if (sent.length === 1) await held;
      await route.continue();
    });
    try {
      await editor.press('Control+Home');
      await expect.poll(() => sent.length, { timeout: 6_000 }).toBe(1);
      expect(sent[0]?.sentenceOffset).toBe(1);
      const newerResponse = page.waitForResponse(
        response =>
          response.url().endsWith('/recent-activity') &&
          response.request().method() === 'PUT' &&
          (response.request().postDataJSON().sentenceOffset ?? 0) > 1,
      );
      await editor.press('Control+End');
      if (departure) {
        // Observe the real fetch option and trigger the existing lifecycle
        // handler while the first request is still blocked before delivery.
        const keepalive = await page.evaluate(() => {
          const original = window.fetch;
          let observed = false;
          window.fetch = (input, init) => {
            if (String(input).endsWith('/recent-activity') && init?.method === 'PUT') observed = init.keepalive === true;
            return original.call(window, input, init);
          };
          try {
            window.dispatchEvent(new PageTransitionEvent('pagehide'));
          } finally {
            window.fetch = original;
          }
          return observed;
        });
        expect(keepalive).toBe(true);
      }
      await expect.poll(() => sent.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(2);
      const latest = sent.at(-1);
      if (!latest) throw new Error('No position report was sent');
      expect(latest.sentenceOffset ?? 0).toBeGreaterThan(1);
      // The initial cursor may equal the newer report. Its GET alone cannot
      // establish reversed delivery; require the newer PUT's own completion.
      expect((await newerResponse).ok()).toBe(true);
      await expect
        .poll(async () => (await readDeliveredActivity(author)).items.find(item => item.deviceType === 'desktop')?.sentenceOffset)
        .toBe(latest.sentenceOffset);
      const newer = (await readDeliveredActivity(author)).items.find(item => item.deviceType === 'desktop');
      const olderResponse = page.waitForResponse(
        response =>
          response.url().endsWith('/recent-activity') &&
          response.request().method() === 'PUT' &&
          response.request().postDataJSON().sentenceOffset === 1,
      );
      release();
      expect((await olderResponse).ok()).toBe(true);
      expect((await readDeliveredActivity(author)).items.find(item => item.deviceType === 'desktop')).toEqual(newer);
      const secondContext = await browser.newContext({ viewport: { width: 390, height: 900 } });
      try {
        const other = await secondContext.newPage();
        const otherAuthor = await authorizeAuthor('desktop', other, { path: writingFixturePath('desktop', f.project, f.scene) });
        expect((await readDeliveredActivity(otherAuthor)).items.find(item => item.deviceType === 'desktop')?.sentenceOffset).toBe(
          latest.sentenceOffset,
        );
      } finally {
        await secondContext.close();
      }
    } finally {
      release();
      await page.unroute(url);
    }
  });
}
