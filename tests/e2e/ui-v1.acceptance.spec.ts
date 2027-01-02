import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { Page, Request } from '@playwright/test';
import { consoleLabels } from '../../app/src/console/labels.js';
import { helpArticles } from '../../app/src/help/articles.js';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { workspaceLabels } from '../../app/src/workspace/labels.js';
import { type AuthorSession, expect, test } from './author-oauth-fixture';
import {
  appendManuscript,
  confirmRevisionRestore,
  confirmWorkImport,
  createOAuthWritingFixture,
  manuscriptEditor as editor,
  expectDeviceDraft,
  expectServerSaved,
  readManuscriptMarkdown as markdown,
  openAccountMenu,
  openLibrary,
  openManuscriptScene,
  openProtectionDetails,
  openRevisionHistory,
  openWorkExport,
  openWorkImport,
  openWorkspacePanelMenu,
  readPersistenceDrafts,
  replaceManuscript,
  seedWritingProject,
  writingFixturePath,
} from './postgres-fixture';
import { preparedAuthorTest } from './prepared-author-session';

const requirePersistence = createRequire(new URL('../../packages/persistence-postgres/package.json', import.meta.url));
type TestPostgresClient = {
  connect(): Promise<void>;
  query(sql: string, parameters?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
};
const { Client } = requirePersistence('pg') as { Client: new (options: { connectionString: string }) => TestPostgresClient };

// Chromium executes every UI case, including shared and public-surface behavior.
// Editing and layout scenarios can prepare a real token once per test.
// Reload, page lifecycle and console navigation retain ordinary browser sign-in.
test.use({ hasTouch: true, preparedAuthorEntries: true });
preparedAuthorTest.use({ hasTouch: true, preparedAuthorEntries: true });
async function expectMarkdown(page: Page, text: string) {
  await expect.poll(() => markdown(page)).toBe(text);
}
async function persistedMarkdown(author: AuthorSession, projectId: string, documentId: string): Promise<string> {
  const response = await author.fetch(`/api/v1/persistence/projects/${projectId}/documents/${documentId}`);
  if (!response.ok()) return '';
  return ((await response.json()) as { revision: { markdown: string } }).revision.markdown;
}
async function seedManuscriptRevisions(author: AuthorSession, documentPath: string, manuscripts: string[]) {
  const clientId = 'revision-history-fixture';
  const initial = await author.fetch(documentPath);
  expect(initial.ok()).toBe(true);
  let current = ((await initial.json()) as { revision: { id: string; markdown: string } }).revision;
  for (const manuscript of manuscripts) {
    const response = await author.fetch(documentPath, {
      method: 'PATCH',
      headers: { Origin: author.origin, 'Idempotency-Key': randomUUID(), 'X-Client-Id': clientId },
      data: {
        baseRevisionId: current.id,
        changes: [{ fromUtf16: 0, toUtf16: current.markdown.length, insert: manuscript }],
        resultingSha256: createHash('sha256').update(manuscript).digest('hex'),
        clientId,
      },
    });
    expect(response.status()).toBe(200);
    current = ((await response.json()) as { revision: { id: string; markdown: string } }).revision;
    expect(current.markdown).toBe(manuscript);
  }
  return current;
}
async function denyWrites(page: Page, enabled: boolean) {
  await page.evaluate(enabled => {
    const probe = window as Window & { __originalIdbPut?: typeof IDBObjectStore.prototype.put; __denyPgDraftWrites?: boolean };
    probe.__denyPgDraftWrites = enabled;
    if (!probe.__originalIdbPut) {
      probe.__originalIdbPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
        if (this.name === 'persistenceDrafts' && probe.__denyPgDraftWrites)
          throw new DOMException('Synthetic draft quota failure', 'QuotaExceededError');
        return (probe.__originalIdbPut as typeof IDBObjectStore.prototype.put).apply(this, args);
      };
    }
  }, enabled);
}

// Keep the original fill-based acceptance intact while comparing it with a
// user-facing selection + typing path. This isolates the automation boundary
// without weakening the canonical persisted-body assertion.
preparedAuthorTest(
  'keyboard select-all replacement saves exactly the intended manuscript',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
    const text = '先に確定した本文。';
    await expectMarkdown(page, '最初の本文。\n次の文章です。');
    await replaceManuscript(page, text);
    await expectMarkdown(page, text);
    const url = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
    await expect
      .poll(async () => {
        const response = await author.fetch(url);
        return response.ok() ? ((await response.json()) as { revision: { markdown: string } }).revision.markdown : '';
      })
      .toBe(text);
  },
);

test('[TEST-UI-001-001] the launcher opens Desktop for new and legacy choices and rejects retired Mobile routes', async ({
  page,
  authorServer,
}) => {
  const origin = authorServer.apiOrigin;
  for (const route of ['/mobile', '/mobile/', '/mobile/projects/p/scenes/s']) {
    const response = await page.request.get(new URL(route, origin).href, { maxRedirects: 0 });
    expect(response.status(), route).toBe(404);
  }
  await page.goto(origin);
  await expect(page.getByRole('button', { name: /mobile|モバイル/iu })).toHaveCount(0);
  await page.getByRole('button', { name: '執筆を始める' }).click();
  await expect(page).toHaveURL(url => url.pathname === '/desktop' || url.pathname === '/desktop/');
  expect(await page.evaluate(() => localStorage.getItem('scriptorium:ui-mode'))).toBe('desktop');
  await page.evaluate(() => localStorage.setItem('scriptorium:ui-mode', 'mobile'));
  await page.goto(new URL('/?store=legacy&lang=ja#writing', origin).href);
  await expect(page).toHaveURL(url => /^\/desktop\/?$/u.test(url.pathname) && url.search === '?lang=ja' && url.hash === '#writing');
});

test('revision history responses and errors stay bound to the scene that requested them', { tag: '@author-desktop' }, async ({
  page,
  authorizeAuthor,
}) => {
  const { project, scene, second, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const aPast = 'Aだけにある過去本文。';
  const aCurrent = 'Aの現在本文。';
  const bPast = 'Bだけにある過去本文。';
  const bCurrent = 'Bの現在本文。';
  const sceneApi = `/api/v1/persistence/projects/${project.id}/documents`;
  await seedManuscriptRevisions(author, `${sceneApi}/${scene.id}`, [aPast, aCurrent]);
  await seedManuscriptRevisions(author, `${sceneApi}/${second.id}`, [bPast, bCurrent]);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expectMarkdown(page, aCurrent);

  const historyUrl = (url: URL) => url.pathname === `${sceneApi}/${scene.id}/revisions`;
  let releaseHistory!: () => void;
  let markHistoryStarted!: () => void;
  const historyGate = new Promise<void>(resolve => {
    releaseHistory = resolve;
  });
  const historyStarted = new Promise<void>(resolve => {
    markHistoryStarted = resolve;
  });
  // The page abandons this request when the document changes; the held route then has nothing to answer.
  let markHistoryHandled!: () => void;
  const historyHandled = new Promise<void>(resolve => {
    markHistoryHandled = resolve;
  });
  await page.route(historyUrl, async route => {
    markHistoryStarted();
    await historyGate;
    await route.continue().catch(() => undefined);
    markHistoryHandled();
  });
  await openRevisionHistory(page);
  await historyStarted;
  await openManuscriptScene(page, second);
  releaseHistory();
  await historyHandled;
  await openRevisionHistory(page);
  const history = page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true });
  await expect(history).toBeVisible();
  await expect(history).toContainText(bPast);
  await expect(history).not.toContainText(aPast);

  await openManuscriptScene(page, scene);
  await page.unroute(historyUrl);
  let releaseFailure!: () => void;
  let markFailureStarted!: () => void;
  const failureGate = new Promise<void>(resolve => {
    releaseFailure = resolve;
  });
  const failureStarted = new Promise<void>(resolve => {
    markFailureStarted = resolve;
  });
  let markFailureHandled!: () => void;
  const failureHandled = new Promise<void>(resolve => {
    markFailureHandled = resolve;
  });
  await page.route(historyUrl, async route => {
    markFailureStarted();
    await failureGate;
    await route
      .fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'A履歴の取得失敗', code: 'TEST_FAILURE' }) })
      .catch(() => undefined);
    markFailureHandled();
  });
  await openRevisionHistory(page);
  await failureStarted;
  await openManuscriptScene(page, second);
  releaseFailure();
  await failureHandled;
  await expect(page.getByText('A履歴の取得失敗', { exact: true })).toHaveCount(0);
  await expect(editor(page)).toContainText(bCurrent);

  await openManuscriptScene(page, scene);
  await page.unroute(historyUrl);
  let releaseInitial!: () => void;
  let markInitialStarted!: () => void;
  const initialGate = new Promise<void>(resolve => {
    releaseInitial = resolve;
  });
  const initialStarted = new Promise<void>(resolve => {
    markInitialStarted = resolve;
  });
  let markInitialHandled!: () => void;
  const initialHandled = new Promise<void>(resolve => {
    markInitialHandled = resolve;
  });
  await page.route(historyUrl, async route => {
    markInitialStarted();
    await initialGate;
    await route.continue().catch(() => undefined);
    markInitialHandled();
  });
  await openRevisionHistory(page);
  await initialStarted;
  const failedDocumentPath = `/api/v1/persistence/projects/${project.id}/documents/${second.id}`;
  const failedDocumentRoute = (url: URL) => url.pathname === failedDocumentPath;
  await page.route(failedDocumentRoute, route =>
    route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '対象の文書を開けませんでした。' }) }),
  );
  await page
    .locator(`.pg-document-list .pg-outline-item[data-document-id="${second.id}"] > .pg-outline-row > .pg-outline-document`)
    .click();
  const editorAlert = page.locator('.pg-editor-column').getByRole('alert');
  await expect(editorAlert).toHaveText('対象の文書を開けませんでした。');
  await expect(editorAlert).toHaveCount(1);
  await expectMarkdown(page, aCurrent);
  await expect(page).toHaveURL(url => url.pathname === writingFixturePath('desktop', project, scene));
  await expect(page.locator(`.pg-outline-item[data-document-id="${scene.id}"] .pg-outline-document`)).toHaveAttribute(
    'aria-current',
    'page',
  );
  releaseInitial();
  await initialHandled;
  await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true })).toHaveCount(0);
  await page.unroute(historyUrl);
  // The previous history entry is B; a failed history read must preserve A.
  const failedHistoryRead = page.waitForResponse(response => failedDocumentRoute(new URL(response.url())) && response.status() === 503);
  await page.goBack();
  await failedHistoryRead;
  await expect(page).toHaveURL(url => url.pathname === writingFixturePath('desktop', project, scene));
  await expect(editorAlert).toHaveText('対象の文書を開けませんでした。');
  await expectMarkdown(page, aCurrent);
  await expect(page.locator(`.pg-outline-item[data-document-id="${scene.id}"] .pg-outline-document`)).toHaveAttribute(
    'aria-current',
    'page',
  );
  await page.unroute(failedDocumentRoute);
  await openManuscriptScene(page, scene);
  await openRevisionHistory(page);
  await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true }).getByRole('status')).toHaveCount(0);
});

preparedAuthorTest(
  'revision history restarts a blocked page after a save on the same scene',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    preparedAuthorTest.setTimeout(58_000);
    const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
    const documentPath = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
    const current = await seedManuscriptRevisions(
      author,
      documentPath,
      Array.from({ length: 50 }, (_, index) => `Revision ${index + 2}.`),
    );
    await authorizeAuthor('desktop', page, { path: writingFixturePath('desktop', project, scene) });
    await expect(editor(page)).toContainText(current.markdown);
    await openRevisionHistory(page);
    const history = page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true });
    await expect(history.locator('article')).toHaveCount(50);

    let releasePage!: () => void;
    let markPageStarted!: () => void;
    let markRefreshStarted!: () => void;
    const pageGate = new Promise<void>(resolve => {
      releasePage = resolve;
    });
    const pageStarted = new Promise<void>(resolve => {
      markPageStarted = resolve;
    });
    const refreshStarted = new Promise<void>(resolve => {
      markRefreshStarted = resolve;
    });
    let pageBlocked = false;
    await page.route(
      url => url.pathname === `${documentPath}/revisions`,
      async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.has('before') && !pageBlocked) {
          pageBlocked = true;
          markPageStarted();
          await pageGate;
        } else if (!url.searchParams.has('before')) {
          markRefreshStarted();
        }
        await route.continue();
      },
    );
    try {
      await history.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true }).click();
      await pageStarted;
      const savedMarkdown = 'A new receipt arrives while history is loading.';
      await replaceManuscript(page, savedMarkdown);
      await expect.poll(async () => persistedMarkdown(author, project.id, scene.id)).toBe(savedMarkdown);
      await expect(page.getByRole('button', { name: '今すぐ保存', exact: true })).toBeDisabled();
      releasePage();
      await refreshStarted;
      await expect(history.locator('article')).toHaveCount(50);
      await expect(history).toContainText(savedMarkdown);
      await expect(history.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true })).toBeEnabled();
    } finally {
      releasePage();
    }
  },
);

preparedAuthorTest(
  'revision history pages tied PostgreSQL revisions through retry, navigation, and restore',
  async ({ page, authorizeAuthor }) => {
    preparedAuthorTest.setTimeout(62_000);
    const { project, scene, second, author } = await createOAuthWritingFixture(authorizeAuthor, page);
    const documentPath = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
    const historyUrl = (url: URL) => url.pathname === `${documentPath}/revisions`;
    const documentResponse = await author.fetch(documentPath);
    expect(documentResponse.ok()).toBe(true);
    let revision = ((await documentResponse.json()) as { revision: { id: string; markdown: string } }).revision;
    const initialRevision = revision;
    let revisionCount = 1;

    async function seedTo(count: number): Promise<void> {
      while (revisionCount < count) {
        const markdown = `Stored revision ${String(revisionCount + 1).padStart(3, '0')}.`;
        const response = await author.fetch(documentPath, {
          method: 'PATCH',
          headers: {
            Origin: new URL(page.url()).origin,
            'Idempotency-Key': randomUUID(),
            'X-Client-Id': 'revision-history-pagination-test',
          },
          data: {
            baseRevisionId: revision.id,
            changes: [{ fromUtf16: 0, toUtf16: revision.markdown.length, insert: markdown }],
            resultingSha256: createHash('sha256').update(markdown).digest('hex'),
            clientId: 'revision-history-pagination-test',
          },
        });
        expect(response.status()).toBe(200);
        revision = ((await response.json()) as { revision: { id: string; markdown: string } }).revision;
        revisionCount += 1;
      }
    }

    async function tieRevisionTimes(): Promise<void> {
      const databaseUrl = process.env.CODEXIA_E2E_DATABASE_URL;
      if (!databaseUrl) throw new Error('the browser test must use its disposable PostgreSQL database');
      const client = new Client({ connectionString: databaseUrl });
      try {
        await client.connect();
        await client.query('BEGIN');
        // The disposable fixture deliberately creates an otherwise impossible timestamp tie.
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query('UPDATE document_revision SET created_at = $1 WHERE project_id = $2 AND document_id = $3', [
          new Date('2020-01-01T00:00:00.000Z'),
          project.id,
          scene.id,
        ]);
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
    }

    async function reopenScene(): Promise<void> {
      await authorizeAuthor('desktop', page, { path: writingFixturePath('desktop', project, scene) });
      await expect(editor(page)).toContainText(revision.markdown);
    }

    await seedTo(50);
    await tieRevisionTimes();
    await reopenScene();
    await openRevisionHistory(page);
    const history = page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true });
    await expect(history.locator('article')).toHaveCount(50);
    await expect(history.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true })).toHaveCount(0);

    await seedTo(51);
    await tieRevisionTimes();
    await reopenScene();
    await openRevisionHistory(page);
    await expect(history.locator('article')).toHaveCount(50);
    const nextPage = history.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true });
    await expect(nextPage).toBeVisible();
    await nextPage.click();
    await expect(history.locator('article')).toHaveCount(51);
    await expect(history).toContainText('最初の本文。');

    await seedTo(150);
    await tieRevisionTimes();
    await reopenScene();
    await openRevisionHistory(page);
    await expect(history.locator('article')).toHaveCount(50);
    let failOnePage = true;
    await page.route(historyUrl, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has('before') && failOnePage) {
        failOnePage = false;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: '履歴ページ取得失敗', code: 'TEST_FAILURE' }),
        });
        return;
      }
      await route.continue();
    });
    await history.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true }).click();
    await expect(history.getByRole('alert')).toContainText('履歴ページ取得失敗');
    await expect(history.locator('article')).toHaveCount(50);
    await history.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true }).click();
    await expect(history.locator('article')).toHaveCount(100);
    const pageIds = await history
      .locator('article')
      .evaluateAll(articles => articles.map(article => article.getAttribute('data-revision-id')));
    expect(new Set(pageIds).size).toBe(100);

    let releasePage!: () => void;
    const pageGate = new Promise<void>(resolve => {
      releasePage = resolve;
    });
    const isOlderPage = (url: URL) => historyUrl(url) && url.searchParams.has('before');
    await page.unroute(historyUrl);
    await page.route(historyUrl, async route => {
      if (isOlderPage(new URL(route.request().url()))) await pageGate;
      await route.continue();
    });
    try {
      const [staleRequest] = await Promise.all([
        page.waitForRequest(request => request.method() === 'GET' && isOlderPage(new URL(request.url()))),
        history.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true }).click(),
      ]);
      await openManuscriptScene(page, second);
      releasePage();
      // The exact request can complete with a response or be canceled during the scene change.
      await staleRequest.response();
      await expect(history).toHaveCount(0);
    } finally {
      releasePage();
      await page.unroute(historyUrl);
    }
    await openRevisionHistory(page);
    await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true })).not.toContainText('Stored revision');

    await page.setViewportSize({ width: 360, height: 800 });
    await authorizeAuthor('desktop', page, { path: writingFixturePath('desktop', project, scene) });
    await expect(editor(page)).toContainText(revision.markdown);
    await openRevisionHistory(page);
    const narrowHistory = page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true });
    const narrowNextPage = narrowHistory.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true });
    await expect(narrowNextPage).toBeVisible();
    await narrowNextPage.scrollIntoViewIfNeeded();
    const buttonBounds = await narrowNextPage.boundingBox();
    if (!buttonBounds) throw new Error('the next-page button has no layout box');
    expect(buttonBounds.x).toBeGreaterThanOrEqual(0);
    expect(buttonBounds.x + buttonBounds.width).toBeLessThanOrEqual(360);
    await narrowNextPage.click();
    await expect(narrowHistory.locator('article')).toHaveCount(100);
    await narrowHistory.getByRole('button', { name: persistenceLabels.olderRevisions, exact: true }).click();
    await expect(narrowHistory.locator('article')).toHaveCount(150);
    const narrowIds = await narrowHistory
      .locator('article')
      .evaluateAll(articles => articles.map(article => article.getAttribute('data-revision-id')));
    expect(new Set(narrowIds).size).toBe(150);
    const originalRevision = narrowHistory.locator(`article[data-revision-id="${initialRevision.id}"]`);
    await expect(originalRevision).toContainText('最初の本文。');
    await originalRevision.getByRole('button', { name: persistenceLabels.restoreRevision, exact: true }).click();
    await confirmRevisionRestore(page);
    await expect(editor(page)).toContainText('最初の本文。');
    await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true })).toHaveCount(0);
    const restoredResponse = await author.fetch(documentPath);
    expect(restoredResponse.ok()).toBe(true);
    const restored = (await restoredResponse.json()) as {
      document: { headRevisionId: string };
      revision: { id: string; markdown: string };
    };
    expect(restored.revision.markdown).toBe(initialRevision.markdown);
    expect(restored.document.headRevisionId).toBe(restored.revision.id);
    expect(restored.revision.id).not.toBe(initialRevision.id);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
  },
);

preparedAuthorTest(
  'a failed Knowledge list does not block the initial document and can be retried in its panel',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    const author = await authorizeAuthor('desktop');
    const headers = { Origin: new URL(page.url()).origin };
    const createdProject = await author.fetch('/api/v1/persistence/projects', {
      method: 'POST',
      headers,
      data: { title: `Knowledge failure ${crypto.randomUUID()}` },
    });
    expect(createdProject.status()).toBe(201);
    const { project } = (await createdProject.json()) as { project: { id: string } };
    const createdDocument = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
      data: { kind: 'scene', title: '唯一のシーン', orderKey: 'a', markdown: '初期本文。' },
    });
    expect(createdDocument.status()).toBe(201);
    const document = ((await createdDocument.json()) as { document: { id: string } }).document;
    const nodesUrl = (url: URL) => url.pathname === `/api/v1/persistence/projects/${project.id}/nodes`;
    let releaseKnowledgeFailure!: () => void;
    let markKnowledgeStarted!: () => void;
    const knowledgeFailureGate = new Promise<void>(resolve => {
      releaseKnowledgeFailure = resolve;
    });
    const knowledgeRequestStarted = new Promise<void>(resolve => {
      markKnowledgeStarted = resolve;
    });
    let nodeRequestCount = 0;
    await page.route(nodesUrl, async route => {
      nodeRequestCount += 1;
      if (nodeRequestCount === 1) {
        markKnowledgeStarted();
        await knowledgeFailureGate;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: '知識一覧を利用できません。', code: 'TEST_FAILURE' }),
        });
        return;
      }
      await route.continue();
    });
    const documentListResponse = page.waitForResponse(
      response => new URL(response.url()).pathname === `/api/v1/persistence/projects/${project.id}/documents`,
    );
    await authorizeAuthor('desktop', page, { path: `/desktop/projects/${project.id}` });
    await documentListResponse;
    await knowledgeRequestStarted;
    const knowledgeFailureResponse = page.waitForResponse(response => nodesUrl(new URL(response.url())) && response.status() === 503);
    releaseKnowledgeFailure();
    await knowledgeFailureResponse;

    await expect(page.locator(`.pg-document-list [data-document-id="${document.id}"]`)).toBeVisible();
    await expectMarkdown(page, '初期本文。');
    const draft = '知識一覧が使えなくても編集して保存できる。';
    await replaceManuscript(page, draft);
    await expect.poll(() => persistedMarkdown(author, project.id, document.id)).toBe(draft);

    const toolbar = page.getByRole('toolbar', { name: workspaceLabels.toolbar });
    await openWorkspacePanelMenu(page);
    await toolbar.getByRole('button', { name: '知識と根拠を表示', exact: true }).click();
    const knowledge = page.locator('[data-workspace-panel="inspector"] .pg-knowledge');
    await expect(knowledge.getByRole('alert')).toContainText('知識一覧を利用できません。');
    await knowledge.getByRole('button', { name: '再試行', exact: true }).click();
    await expect(knowledge.getByRole('alert')).toHaveCount(0);
    await expectMarkdown(page, draft);
  },
);

preparedAuthorTest('same-named scenes show their chapter in the Desktop writing header', async ({ page, authorizeAuthor }) => {
  const { project, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const origin = new URL(page.url()).origin;
  const add = async (data: { kind: 'chapter' | 'scene'; title: string; orderKey: string; parentId?: string }) => {
    const response = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents`, {
      method: 'POST',
      headers: { Origin: origin, 'Idempotency-Key': randomUUID() },
      data: { ...data, markdown: '' },
    });
    expect(response.status(), await response.text()).toBe(201);
    return ((await response.json()) as { document: { id: string } }).document;
  };
  const first = await add({ kind: 'chapter', title: '第一章', orderKey: 'c' });
  const third = await add({ kind: 'chapter', title: '第三章', orderKey: 'd' });
  const source = await add({ kind: 'scene', title: '帰港', orderKey: 'a', parentId: first.id });
  const writing = await add({ kind: 'scene', title: '帰港', orderKey: 'a', parentId: third.id });

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const context = page.getByRole('navigation', { name: '現在の原稿' });
    for (const [document, chapter] of [
      [writing, '第三章'],
      [source, '第一章'],
    ] as const) {
      await authorizeAuthor('desktop', page, { path: writingFixturePath('desktop', project, document) });
      await expect(editor(page)).toBeVisible();
      await expect(context).toBeVisible();
      await expect(context).toContainText(`${project.title} / ${chapter}`);
    }
  }
});

preparedAuthorTest('Desktop Knowledge write failures preserve the proposed name for retry', async ({ page, authorizeAuthor }) => {
  const { project } = await createOAuthWritingFixture(authorizeAuthor, page);
  const failure = '知識候補を保存できませんでした。';
  await page.route(`**/api/v1/persistence/projects/${project.id}/nodes/*`, async route => {
    if (route.request().method() === 'PUT') {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: failure }) });
      return;
    }
    await route.continue();
  });

  const toolbar = page.getByRole('toolbar', { name: workspaceLabels.toolbar });
  await openWorkspacePanelMenu(page);
  await toolbar.getByRole('button', { name: '知識と根拠を表示', exact: true }).click();
  const knowledge = page.locator('[data-workspace-panel="inspector"] .pg-knowledge');
  await knowledge.locator('.pg-knowledge-tools > summary').click();
  const name = knowledge.getByLabel('知識候補を追加');
  await name.fill('失敗する候補');
  await knowledge.getByRole('button', { name: persistenceLabels.saveCandidate, exact: true }).click();
  await expect(knowledge.getByRole('alert')).toHaveText(failure);
  await expect(name).toHaveValue('失敗する候補');
  await page.unroute(`**/api/v1/persistence/projects/${project.id}/nodes/*`);
  await knowledge.getByRole('button', { name: persistenceLabels.saveCandidate, exact: true }).click();
  await expect(knowledge.getByRole('alert')).toHaveCount(0);
  await expect(name).toHaveValue('');
});

test('Desktop keeps its breadcrumb and console navigation usable at 320 CSS pixels', async ({ page, authorizeAuthor }) => {
  const title = '320pxでも切れずに参照できる長い作品名'.repeat(4);
  await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', title);
  const account = page.locator('summary').filter({ hasText: 'アカウント' });
  const consoleButton = page.getByRole('button', { name: consoleLabels.title, exact: true });
  for (const width of [320, 640, 1280, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('.st-studio-breadcrumb strong')).toHaveText(title);
    await expect(account).toBeInViewport();
    await expect(page.getByRole('button', { name: /モバイル/u })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
  }
  await account.focus();
  await page.keyboard.press('Enter');
  await expect(consoleButton).toBeInViewport();
  await consoleButton.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(url => url.pathname === '/console');
});

test('recovery retry after pagehide retains its exact PostgreSQL draft', { tag: '@author-desktop' }, async ({ page, authorizeAuthor }) => {
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const text = '頁を隠しても残る日本語のDraft。';
  await expectMarkdown(page, '最初の本文。\n次の文章です。');
  await page.route('**/api/v1/persistence/projects/*/documents/*', route =>
    route.request().method() === 'PATCH' ? route.abort('failed') : route.continue(),
  );
  await replaceManuscript(page, text);
  await expectMarkdown(page, text);
  await expect
    .poll(async () => (await readPersistenceDrafts(page)).some(draft => draft.documentId === scene.id && draft.markdown === text))
    .toBe(true);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await page.unroute('**/api/v1/persistence/projects/*/documents/*');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expectMarkdown(page, text);
  await expect
    .poll(async () => {
      const response = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}`);
      return response.ok() ? ((await response.json()) as { revision: { markdown: string } }).revision.markdown : '';
    })
    .toBe(text);
  await expectServerSaved(page);
});

test('Desktop preserves the saved Japanese manuscript through reading, editing and reload', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, '');
  const text = '東京《とうきょう》へ向かう。\n日本語😀の本文。';
  await editor(page).click();
  await page.keyboard.insertText(text);
  await expectMarkdown(page, text);
  // "Saved" can reflect the previous revision. The reader must open only
  // after this exact manuscript is durable in PostgreSQL.
  await expect
    .poll(async () => {
      const response = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}`);
      return response.ok() ? ((await response.json()) as { revision: { markdown: string } }).revision.markdown : '';
    })
    .toBe(text);
  await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
  await expect(page.getByRole('region', { name: persistenceLabels.manuscriptReading })).toContainText('東京');
  await page.getByRole('button', { name: persistenceLabels.backToEditing }).click();
  await expectMarkdown(page, text);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expectMarkdown(page, text);
});

test('Desktop keeps the caret and selection through reading and back', async ({ page, authorizeAuthor }) => {
  await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, '');
  await editor(page).click();
  await page.keyboard.insertText('春の朝です。');
  // [anchor, head]: a caret after 朝, then の朝 selected forwards and backwards.
  for (const [anchor, head] of [
    [3, 3],
    [1, 3],
    [3, 1],
  ] as const) {
    await page.keyboard.press('Home');
    for (let step = 0; step < anchor; step += 1) await page.keyboard.press('ArrowRight');
    for (let step = anchor; step < head; step += 1) await page.keyboard.press('Shift+ArrowRight');
    for (let step = anchor; step > head; step -= 1) await page.keyboard.press('Shift+ArrowLeft');
    await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
    await expect(page.getByRole('region', { name: persistenceLabels.manuscriptReading })).toBeVisible();
    await page.getByRole('button', { name: persistenceLabels.backToEditing }).click();
    // The editor takes the focus back from the toggle by itself.
    await expect(editor(page)).toBeFocused();
    // CodeMirror writes its retained selection to the DOM in the same update that marks itself focused.
    await expect(page.locator('.cm-editor')).toHaveClass(/cm-focused/u);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const selection = window.getSelection();
          return [selection?.anchorOffset, selection?.focusOffset];
        }),
      )
      .toEqual([anchor, head]);
  }
  // The same by keyboard. The history of the editing surface survives the round trips.
  await page.getByRole('button', { name: persistenceLabels.read, exact: true }).press('Enter');
  await page.getByRole('button', { name: persistenceLabels.backToEditing }).press('Enter');
  await expect(editor(page)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.cm-placeholder')).toBeVisible();
});

test('Desktop opens a different document at its own viewport start', async ({ page, authorizeAuthor }) => {
  const manuscript = Array.from({ length: 100 }, (_, index) => `第${index + 1}段落。本文の位置を確認するための長い段落です。`).join('\n');
  const { project, second, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, manuscript);
  // Seed B without opening it or creating a saved position for it. Only visible lines exist in CodeMirror's DOM.
  await seedManuscriptRevisions(author, `/api/v1/persistence/projects/${project.id}/documents/${second.id}`, [`次の原稿。\n${manuscript}`]);

  const panelBody = page.locator('[data-workspace-panel="editor"] > .st-workspace-panel-body');
  const firstLine = page.locator('.cm-line', { hasText: '第1段落。' });
  await expect(firstLine).toBeInViewport();
  await panelBody.evaluate(element => {
    element.scrollTop = 420;
  });
  await expect.poll(() => panelBody.evaluate(element => element.scrollTop)).toBeGreaterThan(100);
  await expect(firstLine).not.toBeInViewport();

  await openManuscriptScene(page, second);
  await expect(page.locator('.cm-line', { hasText: '次の原稿。' })).toBeInViewport();
});

test('Desktop reveals the resumed caret of a long manuscript after reload', async ({ page, authorizeAuthor }) => {
  const manuscript = Array.from({ length: 80 }, (_, index) => `第${index + 1}段落。`).join('\n');
  const { project, scene, second, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, manuscript);
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+Home');
  for (let line = 1; line < 60; line += 1) await page.keyboard.press('ArrowDown');
  const resumed = page.locator('.cm-line', { hasText: '第60段落。' });
  await expect(resumed).toBeInViewport();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.entries(localStorage)
          .filter(([key]) => key.startsWith('scriptorium:writing-resume:'))
          .map(([, value]) => (JSON.parse(value) as { cursorSentenceIndex: number }).cursorSentenceIndex),
      ),
    )
    .toEqual([60]);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(resumed).toBeInViewport();

  // Merely opening B must not replace A's saved writing position.
  await openManuscriptScene(page, second);
  await expect(resumed).toHaveCount(0);
  await openManuscriptScene(page, scene);
  await expect(resumed).toBeInViewport();

  // Another device adds a paragraph in front: the 60th sentence is now a different one, so nothing is resumed.
  const documentPath = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
  await seedManuscriptRevisions(author, documentPath, [`追加の段落。\n${manuscript}`]);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(page.locator('.cm-line', { hasText: '追加の段落。' })).toBeInViewport();
  await expect(page.getByRole('status').filter({ hasText: '原稿が変わったため、再開位置を復元できません' })).toBeVisible();

  // Continuing the same stale position by hand also reveals the caret instead of leaving the panel where it was.
  const added = page.locator('.cm-line', { hasText: '追加の段落。' });
  await page.locator('[data-workspace-panel="editor"] > .st-workspace-panel-body').evaluate(element => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(added).not.toBeInViewport();
  await page.locator('.pg-library-continue > summary').click();
  await page.getByRole('region', { name: '続きから' }).getByRole('button', { name: '続きを書く' }).click();
  await expect(added).toBeInViewport();

  await editor(page).focus();
  await page.keyboard.insertText('冒頭。');
  await expect(page.locator('.cm-line').first()).toHaveText('冒頭。追加の段落。');
});

/** True when the paragraph intersects the viewport and is the topmost element at its centre, so no ancestor clips or covers it. */
async function readerParagraphReadable(page: Page, needle: string): Promise<boolean> {
  return page
    .getByRole('region', { name: persistenceLabels.manuscriptReading })
    .locator('.ruby-line', { hasText: needle })
    .first()
    .evaluate(element => {
      const rect = element.getBoundingClientRect();
      const x = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
      const y = Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1);
      const intersects =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.right > 0 &&
        rect.left < window.innerWidth &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight;
      const top = document.elementFromPoint(x, y);
      return intersects && top !== null && element.contains(top);
    });
}

preparedAuthorTest(
  'Desktop reader reflows first-to-last Japanese paragraphs without paging controls at narrow viewports',
  async ({ page, authorizeAuthor }) => {
    for (const width of [320, 390, 1440]) {
      for (const direction of ['horizontal', 'vertical'] as const) {
        await page.setViewportSize({ width, height: 844 });
        const text = Array.from({ length: 130 }, (_, index) => `第${index + 1}段落｜日本語の本文を読む。`).join('\n');
        await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, text);
        if (width < 760) {
          // The multi-panel Desktop workbench scrolls horizontally below 760px by design.
          // Read in one panel so the reader itself is checked for reflow.
          const panels = page.getByRole('toolbar', { name: workspaceLabels.toolbar }).locator('details');
          await openWorkspacePanelMenu(page);
          // A confirmed hide is auto-saved, so a later narrow viewport in this loop starts with the outline already hidden.
          const hideOutline = panels.getByRole('button', { name: '作品と構成を隠す', exact: true });
          if (await hideOutline.count()) await hideOutline.click();
          if (await panels.evaluate(element => (element as HTMLDetailsElement).open)) await panels.locator('summary').click();
        }
        await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
        const displayMenu = page.locator('.pg-editor-display-menu');
        if (!(await displayMenu.evaluate(element => (element as HTMLDetailsElement).open))) await displayMenu.locator('summary').click();
        await page.getByLabel('組方向').selectOption(direction);
        await displayMenu.locator('summary').click();

        const reader = page.getByRole('region', { name: persistenceLabels.manuscriptReading });
        await expect(reader).toBeVisible();
        // Retired Mobile Web pager: no page controls, tap zones or pager hooks.
        await expect(page.getByRole('button', { name: /^(前|次)のページ$/ })).toHaveCount(0);
        await expect(page.locator('.reading-pager, .reading-pager-content')).toHaveCount(0);
        await expect(reader).toHaveCSS('writing-mode', 'horizontal-tb');
        await expect(reader.locator('.ruby-line').first()).toHaveCSS(
          'writing-mode',
          direction === 'vertical' ? 'vertical-rl' : 'horizontal-tb',
        );
        const lines = reader.locator('.ruby-line');
        await expect(lines).toHaveCount(130);
        await lines.first().scrollIntoViewIfNeeded();
        await expect.poll(() => readerParagraphReadable(page, '第1段落')).toBe(true);
        await lines.last().scrollIntoViewIfNeeded();
        await expect.poll(() => readerParagraphReadable(page, '第130段落')).toBe(true);
        if (direction === 'horizontal') {
          // The reading region itself must not overflow or be clipped sideways. The page-wide width is not asserted:
          // the multi-panel Desktop workbench and vertical writing keep their canonical horizontal scroll.
          const fit = await reader.evaluate(element => {
            const rect = element.getBoundingClientRect();
            return {
              overflow: element.scrollWidth - element.clientWidth,
              left: rect.left,
              right: rect.right,
              viewport: window.innerWidth,
            };
          });
          expect(fit.overflow).toBeLessThanOrEqual(1);
          expect(fit.left).toBeGreaterThanOrEqual(0);
          expect(fit.right).toBeLessThanOrEqual(fit.viewport + 1);
          for (const line of [lines.first(), lines.last()]) {
            const box = await line.boundingBox();
            if (!box) throw new Error('the manuscript line has no layout box');
            expect(box.x + box.width).toBeLessThanOrEqual(fit.viewport + 1);
          }
        }
        await page.getByRole('button', { name: persistenceLabels.backToEditing }).click();
        await expect(editor(page)).toBeVisible();
        await expect(page.locator('.cm-line', { hasText: '第130段落' })).toBeInViewport();
      }
    }
  },
);

preparedAuthorTest(
  'profile-selected workspace panels remain discoverable in the PostgreSQL workspace',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    const { project, author } = await createOAuthWritingFixture(authorizeAuthor, page);
    const response = await author.fetch(`/api/projects/${project.id}/contributions`);
    expect(response.ok()).toBe(true);
    const catalog = await response.json();
    const contributions = Array.isArray(catalog) ? catalog : catalog.contributions;
    expect(Array.isArray(contributions)).toBe(true);
    const menu = page.locator('.st-workspace-panel-menu');
    await openWorkspacePanelMenu(page);
    for (const item of contributions.filter(
      (item: { kind: string; contexts: string[] }) => item.kind === 'panel' && item.contexts.includes('workspace'),
    )) {
      const row = menu.locator('.st-workspace-panel-menu-item').filter({
        has: page.getByText(item.title, { exact: true }),
      });
      await expect(row.getByRole('button').first()).toBeVisible();
    }
    await expect(editor(page)).toBeVisible();
  },
);

preparedAuthorTest(
  'UX canon keeps the manuscript visible and stable through PostgreSQL save responses',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    await createOAuthWritingFixture(authorizeAuthor, page);
    await editor(page).evaluate(element => {
      element.dataset.originalEditor = 'retained';
    });
    await replaceManuscript(page, '保存応答でも選択と同じエディタを保持する。');
    await expectServerSaved(page);
    await expect(editor(page)).toHaveAttribute('data-original-editor', 'retained');
    await editor(page).press('Control+A');
    await page.locator('.pg-editor-selection-menu > summary').click();
    await page.getByRole('button', { name: persistenceLabels.anchorSelection }).click();
    await expect(page.locator('.pg-notice')).toContainText('本文の根拠を保存しました');
  },
);

preparedAuthorTest(
  'UX canon puts Japanese prose before optional chrome at narrow and wide Desktop widths',
  async ({ page, authorizeAuthor }) => {
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const prose = '本文を中心に読める幅と余白を保つ。'.repeat(20);
      await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, prose);
      await expectMarkdown(page, prose);
      const box = await editor(page).boundingBox();
      if (!box) throw new Error('the editor has no layout box');
      expect(box.width).toBeGreaterThan(200);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
    }
  },
);

preparedAuthorTest(
  'UX canon preserves focus and recovery when journal storage fails and returns',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
    await denyWrites(page, true);
    const text = '保存領域が戻るまで失わない原稿。';
    await replaceManuscript(page, text);
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expectMarkdown(page, text);
    await denyWrites(page, false);
    await editor(page).press('End');
    await editor(page).press('!');
    const expectedMarkdown = `${text}!`;
    await expect
      .poll(async () => {
        const drafts = await readPersistenceDrafts(page);
        if (drafts.some(draft => draft.documentId === scene.id && draft.markdown === expectedMarkdown)) return true;
        return (await persistedMarkdown(author, project.id, scene.id)) === expectedMarkdown;
      })
      .toBe(true);
    await expect(editor(page)).toContainText(text);
  },
);

preparedAuthorTest('UX canon keeps Desktop usable with long Japanese titles and enlarged text', async ({ page, authorizeAuthor }) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const prose = '大きな文字でも読み書きできる。'.repeat(10);
    await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', '長い日本語の章題'.repeat(8), prose);
    await expectMarkdown(page, prose);
    const displayMenu = page.locator('.pg-editor-display-menu');
    if (!(await displayMenu.evaluate(element => (element as HTMLDetailsElement).open))) await displayMenu.locator('summary').click();
    await page.getByLabel('原稿の文字サイズ').fill('24');
    await expect(editor(page)).toHaveCSS('font-size', '24px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
    await expect(page.getByRole('button', { name: '今すぐ保存' })).toBeVisible();
  }
});

test('guarded console navigation preserves journaled text when PostgreSQL is unavailable', async ({ page, authorizeAuthor }) => {
  const { project, scene } = await createOAuthWritingFixture(authorizeAuthor, page);
  const documentPath = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
  await page.route(
    url => url.pathname === documentPath,
    route =>
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 503, json: { error: 'Manuscript saving temporarily unavailable' } })
        : route.continue(),
  );
  const draft = '移動後にも回復できる現在の原稿。';
  await replaceManuscript(page, draft);
  await expect
    .poll(() => readPersistenceDrafts(page).then(records => records.find(record => record.documentId === scene.id)?.markdown))
    .toBe(draft);
  const consoleButton = page.getByRole('button', { name: consoleLabels.title, exact: true });
  await editor(page).dispatchEvent('compositionstart', { data: 'にほんご' });
  await openAccountMenu(page);
  await consoleButton.click();
  await expect(page.getByRole('alert').filter({ hasText: '管理コンソールへの移動を停止しました' }).first()).toBeVisible();
  await expectMarkdown(page, draft);
  await editor(page).dispatchEvent('compositionend', { data: '日本語' });
  await openAccountMenu(page);
  await consoleButton.click();
  await expect(page).toHaveURL(url => url.pathname === '/console');
  await authorizeAuthor('desktop', page, { path: writingFixturePath('desktop', project, scene) });
  await expectMarkdown(page, draft);
});

test('optional terminology cancels work at pagehide and resumes at pageshow', { tag: '@author-desktop' }, async ({
  page,
  authorizeAuthor,
}) => {
  // The Full profile lane provides the terminology resolver.
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns this acceptance case.
  test.skip(process.env.CODEXIA_PROFILE !== 'full', 'The terminology resolver is selected by the Full profile.');
  const { project } = await createOAuthWritingFixture(authorizeAuthor, page);
  const resolverPath = `/api/projects/${project.id}/actions/search.terms.resolve`;
  const manuscript = 'Lantern Harborの用語を確認する。';
  const targetsManuscript = (request: Request) =>
    new URL(request.url()).pathname === resolverPath && request.postDataJSON()?.input?.text === manuscript;

  let releaseRequest!: () => void;
  const heldRequest = new Promise<void>(resolve => {
    releaseRequest = resolve;
  });
  let blocked = false;
  await page.route(
    url => url.pathname === resolverPath,
    async route => {
      if (!blocked && targetsManuscript(route.request())) {
        blocked = true;
        await heldRequest;
        // A cancelled request may already have expired at the browser boundary.
        await route.continue().catch(() => undefined);
        return;
      }
      await route.continue();
    },
  );
  try {
    const started = page.waitForRequest(targetsManuscript);
    await replaceManuscript(page, manuscript);
    const runningRequest = await started;
    const cancelled = page.waitForEvent('requestfailed', request => request === runningRequest);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await cancelled;
    releaseRequest();

    const resumed = page.waitForResponse(response => targetsManuscript(response.request()));
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    expect((await resumed).ok()).toBe(true);
    await expectMarkdown(page, manuscript);
    await editor(page).press('End');
    await editor(page).press('!');
    await expectMarkdown(page, `${manuscript}!`);
  } finally {
    releaseRequest();
  }
});

test('[TEST-DATA-006-004] desktop author can download a portable work and import it without replacing the source', {
  tag: '@author-desktop',
}, async ({ page, authorizeAuthor }) => {
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const decoy = await seedWritingProject(author.fetch, author.origin, `別作品 ${randomUUID()}`, '別作品の本文。');
  await openLibrary(page);
  await expect(page.locator(`a[href="/desktop/projects/${decoy.project.id}"]`)).toBeVisible();
  const transfer = await openWorkExport(page, project.id);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    transfer.getByRole('button', { name: '作品JSONをダウンロード' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^codexia-.*\.json$/u);
  const location = await download.path();
  if (!location) throw new Error('the export download has no local path');
  const json = await readFile(location, 'utf8');
  const archive = JSON.parse(json) as { format: string; documents: Array<{ id: string; markdown: string }> };
  expect(archive.format).toBe('codexia-work/v1');
  expect(archive.documents.find(item => item.id === scene.id)?.markdown).toContain('最初の本文。');

  const [openExport] = await Promise.all([
    page.waitForEvent('download'),
    transfer.getByRole('button', { name: '離脱用 ZIP をダウンロード' }).click(),
  ]);
  expect(openExport.suggestedFilename()).toBe(`codexia-work-${project.id}.zip`);
  const zipPath = await openExport.path();
  if (!zipPath) throw new Error('the ZIP download has no local path');
  expect((await readFile(zipPath)).subarray(0, 4).toString('hex')).toBe('504b0304');
  await expect(transfer.getByRole('status')).toBeVisible();
  await transfer.getByRole('button', { name: '閉じる', exact: true }).click();
  const importDialog = await openWorkImport(page);

  const importResponse = page.waitForResponse(
    response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/persistence/import',
  );
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: 'portable-work.json',
    mimeType: 'application/json',
    buffer: Buffer.from(json),
  });
  await confirmWorkImport(page);
  const currentProject = ((await (await importResponse).json()) as { project: { id: string } }).project.id;
  expect(currentProject).not.toBe(project.id);
  await expect(importDialog.locator(`a[href="/desktop/projects/${currentProject}"]`)).toBeVisible();
  const imported = await author.fetch(`/api/v1/persistence/projects/${currentProject}/documents`);
  expect(imported.ok()).toBe(true);
  const body = (await imported.json()) as { documents: Array<{ id: string; title: string }> };
  expect(body.documents.some(item => item.id === scene.id)).toBe(true);
  const original = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}`);
  expect(original.ok()).toBe(true);
  expect(((await original.json()) as { revision: { markdown: string } }).revision.markdown).toContain('最初の本文。');
});

preparedAuthorTest(
  'leaving the library cancels an unfinished open ZIP download',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    const { project } = await createOAuthWritingFixture(authorizeAuthor, page);
    await openLibrary(page);
    const transfer = await openWorkExport(page, project.id);
    const path = `/api/v1/persistence/projects/${project.id}/open-export`;
    let releaseRequest!: () => void;
    const heldRequest = new Promise<void>(resolve => {
      releaseRequest = resolve;
    });
    await page.route(
      url => url.pathname === path,
      async route => {
        await heldRequest;
        await route.continue().catch(() => undefined);
      },
    );
    let downloads = 0;
    page.on('download', () => {
      downloads += 1;
    });
    try {
      const started = page.waitForRequest(request => new URL(request.url()).pathname === path);
      await transfer.getByRole('button', { name: '離脱用 ZIP をダウンロード' }).click();
      const request = await started;
      const cancelled = page.waitForEvent('requestfailed', candidate => candidate === request);
      await transfer.getByRole('button', { name: '閉じる', exact: true }).click();
      await page.getByRole('link', { name: 'ヘルプ', exact: true }).click();
      await expect(transfer).toHaveCount(0);
      await cancelled;
      releaseRequest();
      await page.getByRole('link', { name: 'マイライブラリ', exact: true }).click();
      const reopened = await openWorkExport(page, project.id);
      await expect(reopened.getByRole('button', { name: '離脱用 ZIP をダウンロード' })).toBeEnabled();
      expect(downloads).toBe(0);
    } finally {
      releaseRequest();
    }
  },
);

// The measured opening position includes the focus and scroll effects of ordinary sign-in.
test('keeps the manuscript near its scene title with one concise protection status', async ({ page, authorizeAuthor }) => {
  const { project, scene } = await createOAuthWritingFixture(authorizeAuthor, page);
  const measured: Array<{ mode: string; width: number; height: number; top: number; protectionCount: number; pageWidth: number }> = [];
  for (const sample of [
    { mode: 'desktop' as const, width: 1440, height: 900 },
    { mode: 'desktop' as const, width: 1024, height: 768 },
  ]) {
    await page.setViewportSize({ width: sample.width, height: sample.height });
    await authorizeAuthor('desktop', page, { path: writingFixturePath('desktop', project, scene) });
    await expect(editor(page)).toBeVisible();
    const geometry = await page.evaluate(() => {
      const firstLine = document.querySelector<HTMLElement>('.pg-editor .cm-line');
      if (!firstLine) throw new Error('The first manuscript line is missing');
      const { top, bottom, left, right, height } = firstLine.getBoundingClientRect();
      const visible = (element: Element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      return {
        firstLine: { top, bottom, left, right, height },
        actionBounds: [...document.querySelectorAll<HTMLElement>('.pg-editor-actions > *')].map(element => {
          const rect = element.getBoundingClientRect();
          return { label: element.textContent?.trim(), x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }),
        visibleProtection: [...document.querySelectorAll('.pg-save-state')].filter(visible).map(element => element.textContent?.trim()),
        visibleAlerts: [...document.querySelectorAll('[role="alert"]')].filter(visible).map(element => element.textContent?.trim()),
        pageWidth: document.documentElement.scrollWidth,
      };
    });
    measured.push({
      mode: sample.mode,
      width: sample.width,
      height: sample.height,
      top: geometry.firstLine.top,
      protectionCount: geometry.visibleProtection.length,
      pageWidth: geometry.pageWidth,
    });
    console.log(`authoring elements ${sample.width}: ${JSON.stringify(geometry.actionBounds)}`);
    await page.screenshot({ path: `/dev/shm/codexia-authoring-after-${sample.mode}-${sample.width}.png` });
  }
  console.log(`authoring after: ${JSON.stringify(measured)}`);
  for (const sample of measured) {
    const target = sample.height / 3;
    expect(sample.top, `${sample.mode} ${sample.width}x${sample.height}`).toBeLessThanOrEqual(target);
    expect(sample.protectionCount, `${sample.mode} ${sample.width}x${sample.height}`).toBe(1);
    expect(sample.pageWidth, `${sample.mode} ${sample.width}x${sample.height}`).toBe(sample.width);
  }
  await expectServerSaved(page);
  await expect(await openProtectionDetails(page)).toBeVisible();
  expect(await page.locator('.pg-editor-actions').count()).toBe(1);
});

preparedAuthorTest(
  'journal writes do not spam live save status while a server receipt remains exact',
  async ({ page, authorizeAuthor }) => {
    const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, '');
    await openProtectionDetails(page);
    await expectServerSaved(page);
    await page.evaluate(() => {
      const summary = document.querySelector('.pg-save-state button[popovertarget]');
      if (!summary) throw new Error('The save status disclosure is missing');
      const probe = window as Window & { __saveStatusChanges?: string[] };
      probe.__saveStatusChanges = [];
      new MutationObserver(() => {
        if (summary.getAttribute('aria-live') === 'polite') probe.__saveStatusChanges?.push(summary.textContent?.trim() ?? '');
      }).observe(summary, { subtree: true, childList: true, characterData: true });
    });
    await editor(page).pressSequentially('abcdefgh', { delay: 140 });
    await expectMarkdown(page, 'abcdefgh');
    await expectDeviceDraft(page, 'abcdefgh');
    const summary = page.locator('.pg-save-state button[popovertarget]');
    await expect(page.locator('.pg-save-state')).toHaveAttribute('data-state', 'draft');
    await expect(summary).toHaveAttribute('aria-live', 'off');
    expect(await page.evaluate(() => (window as Window & { __saveStatusChanges?: string[] }).__saveStatusChanges ?? [])).toEqual([]);
    await expectServerSaved(page);
    await expect(summary).toHaveAttribute('aria-live', 'polite');
    const changes = await page.evaluate(() => (window as Window & { __saveStatusChanges?: string[] }).__saveStatusChanges ?? []);
    expect(changes.length).toBeLessThanOrEqual(3);
    expect(await persistedMarkdown(author, project.id, scene.id)).toBe('abcdefgh');
    await expectServerSaved(page);
  },
);

preparedAuthorTest('save details keep the confirmed work version separate from later device input', async ({ page, authorizeAuthor }) => {
  const initial = 'A。作品に保存した文。';
  const firstAddition = '\nB。先に送信した文。';
  const secondAddition = '\nC。その後に入力した文。';
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, initial);
  const details = await openProtectionDetails(page);
  const path = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise<void>(resolve => {
    releaseSecond = resolve;
  });
  let requests = 0;
  await page.route(
    url => url.pathname === path,
    async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await (++requests === 1 ? firstGate : secondGate);
      await route.continue();
    },
  );

  try {
    await expectMarkdown(page, initial);
    await appendManuscript(page, firstAddition);
    await expectMarkdown(page, initial + firstAddition);
    await expect.poll(() => requests).toBe(1);
    await appendManuscript(page, secondAddition);
    await expectMarkdown(page, initial + firstAddition + secondAddition);
    await expect
      .poll(async () => (await readPersistenceDrafts(page)).find(draft => draft.documentId === scene.id)?.markdown)
      .toBe(initial + firstAddition + secondAddition);

    await expect(details).toHaveAttribute('data-state', 'saving');
    await expect(details.locator('button[popovertarget]')).toHaveAttribute('aria-live', 'off');
    await expect.poll(() => persistedMarkdown(author, project.id, scene.id)).toBe(initial);

    releaseFirst();
    await expect.poll(() => persistedMarkdown(author, project.id, scene.id)).toBe(initial + firstAddition);
    await expect(details).not.toHaveAttribute('data-state', 'saved');

    releaseSecond();
    await expect.poll(() => persistedMarkdown(author, project.id, scene.id)).toBe(initial + firstAddition + secondAddition);
    await expectServerSaved(page);
  } finally {
    releaseFirst();
    releaseSecond();
  }
});

preparedAuthorTest(
  'ruby and emphasis are added from the selection menu and read through the shared notation',
  async ({ page, authorizeAuthor }) => {
    const { author, project, scene } = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      undefined,
      '東京の秘密\n｜東京《とうきょう》と《《重要》》\nそして…',
    );
    const input = editor(page);
    const firstLine = input.locator('.cm-line').first();
    const select = async (from: number, to: number) => {
      await input.press('Control+Home');
      for (let index = 0; index < from; index++) await input.press('ArrowRight');
      for (let index = from; index < to; index++) await input.press('Shift+ArrowRight');
    };
    // Right-click inside the selection, as a pointer would: the caret boxes of the selected characters.
    const openMenu = async () => {
      const box = await page.locator('.cm-selectionBackground').first().boundingBox();
      if (!box) throw new Error('selection is not drawn');
      // The native menu with copy and paste stays: the event is not cancelled and the editor keeps focus.
      await page.evaluate(() => {
        const probe = window as Window & { __menuCancelled?: boolean };
        probe.__menuCancelled = undefined;
        window.addEventListener(
          'contextmenu',
          event => {
            probe.__menuCancelled = event.defaultPrevented;
          },
          { once: true },
        );
      });
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
      await expect.poll(() => page.evaluate(() => (window as Window & { __menuCancelled?: boolean }).__menuCancelled)).toBe(false);
      await expect(input).toBeFocused();
      return page.getByRole('toolbar', { name: '書式' });
    };

    const toolbar = page.getByRole('toolbar', { name: '書式' });
    // A completed pointer selection offers the tools without taking the editor's focus.
    const range = await firstLine.evaluate(line => {
      const range = document.createRange();
      const node = line.firstChild;
      if (!node) throw new Error('manuscript text is missing');
      range.setStart(node, 0);
      range.setEnd(node, 2);
      const rect = range.getBoundingClientRect();
      return { x: rect.left, right: rect.right, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(range.x + 1, range.y);
    await page.mouse.down();
    await page.mouse.move(range.right - 1, range.y, { steps: 5 });
    await page.mouse.up();
    await expect(toolbar).toBeVisible();
    await expect(input).toBeFocused();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await input.press('Control+c');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('東京');
    await input.press('Escape');
    await expect(toolbar).toBeHidden();
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('東京');

    // The same tools are explicitly reachable by keyboard, without a native context menu.
    await select(0, 2);
    const actions = page.locator('.pg-editor-selection-menu');
    await actions.locator('summary').press('Enter');
    await actions.getByRole('button', { name: '選択範囲の操作' }).press('Enter');
    await expect(toolbar.getByRole('button', { name: 'ルビ' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('東京');
    await input.press('Control+a');
    await actions.locator('summary').press('Enter');
    await actions.getByRole('button', { name: '選択範囲の操作' }).press('Enter');
    await expect(toolbar.getByRole('button', { name: 'ルビ' })).toBeDisabled();
    await expect(toolbar.locator('button:not(:disabled)').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    await select(0, 2);
    await openMenu();
    await input.press('ArrowRight');
    await expect(toolbar).toBeHidden();
    await select(0, 2);
    await openMenu();
    await input.dispatchEvent('compositionstart', { data: 'にほんご' });
    await expect(toolbar).toBeHidden();
    await input.dispatchEvent('compositionend', { data: '' });
    await expect(firstLine).toHaveText('東京の秘密');

    // Saving a preferred expression is an explicit action, not a change to the selected manuscript.
    await select(0, 2);
    await (await openMenu()).getByRole('button', { name: '語彙登録' }).click();
    const vocabularyDialog = page.getByRole('dialog', { name: '語彙庫に表現を登録' });
    await expect(vocabularyDialog.getByLabel('表現', { exact: true })).toHaveValue('東京');
    await vocabularyDialog.getByRole('radio', { name: '好き', exact: true }).check();
    await vocabularyDialog.getByLabel('メモ（任意）').fill('物語の舞台');
    await vocabularyDialog.getByRole('button', { name: '語彙庫に保存' }).click();
    await expect(vocabularyDialog).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(firstLine).toHaveText('東京の秘密');
    const panelMenu = page.locator('.st-workspace-panel-menu');
    await openWorkspacePanelMenu(page);
    await panelMenu.getByRole('searchbox').fill('語彙庫');
    await panelMenu.getByRole('button', { name: '語彙庫を一時参照' }).click();
    const vocabulary = page.locator('[data-reference-panel="vocabulary"]');
    const entry = vocabulary.getByRole('listitem').filter({ hasText: '東京' });
    await expect(entry).toContainText('好き');
    await expect(entry).toContainText('物語の舞台');
    await vocabulary.getByRole('button', { name: '閉じる', exact: true }).click();

    // Registering a term only opens the existing draft, and does not overwrite a draft already there.
    await select(0, 2);
    await (await openMenu()).getByRole('button', { name: '用語登録' }).click();
    const candidate = page.locator('[data-ux-control="KNO-01.B"]');
    await expect(candidate.getByLabel('知識候補を追加')).toHaveValue('東京');
    await expect(candidate.getByLabel('種類')).toHaveValue('term');
    await select(3, 5);
    await (await openMenu()).getByRole('button', { name: '用語登録' }).click();
    await expect(candidate.getByLabel('知識候補を追加')).toHaveValue('東京');
    // After saving, the existing form retains its term type and accepts the next selected term.
    await candidate.getByRole('button', { name: persistenceLabels.saveCandidate, exact: true }).click();
    await expect(candidate.getByLabel('知識候補を追加')).toHaveValue('');
    await expect(candidate.getByLabel('種類')).toHaveValue('term');
    await select(3, 5);
    await (await openMenu()).getByRole('button', { name: '用語登録' }).click();
    await expect(candidate.getByLabel('知識候補を追加')).toHaveValue('秘密');
    await candidate.getByLabel('知識候補を追加').fill('');
    await candidate.getByLabel('種類').selectOption('place');
    await select(3, 5);
    await (await openMenu()).getByRole('button', { name: '用語登録' }).click();
    await expect(candidate.getByLabel('知識候補を追加')).toHaveValue('');
    await expect(candidate.getByLabel('種類')).toHaveValue('place');
    await expect(firstLine).toHaveText('東京の秘密');

    await select(0, 2);
    await (await openMenu()).getByRole('button', { name: 'ルビ' }).click();
    const dialog = page.getByRole('dialog', { name: 'ルビ' });
    await expect(dialog.getByLabel('親文字')).toHaveValue('東京');
    await dialog.getByLabel('読み').fill('とうきょう');
    await dialog.getByLabel('読み').press('Enter');
    await expect(firstLine).toHaveText('｜東京《とうきょう》の秘密');
    await input.press('Control+z');
    await expect(firstLine).toHaveText('東京の秘密');
    await input.press('Control+Shift+z');

    await select(11, 13);
    await (await openMenu()).getByRole('button', { name: '傍点' }).click();
    await expect(firstLine).toHaveText('｜東京《とうきょう》の《《秘密》》');
    await expect(firstLine.locator('.cm-bouten')).toHaveText('秘密');
    // Formatting a selection leaves a lone ellipsis the author already has.
    await input.press('Control+End');
    await input.press('Shift+Home');
    await (await openMenu()).getByRole('button', { name: '傍点' }).click();
    const saved = '｜東京《とうきょう》の《《秘密》》\n｜東京《とうきょう》と《《重要》》\n《《そして…》》';
    await expect.poll(() => persistedMarkdown(author, project.id, scene.id)).toBe(saved);

    await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
    const reader = page.getByRole('region', { name: persistenceLabels.manuscriptReading });
    await expect(reader.locator('ruby')).toHaveCount(2);
    await expect(reader.locator('.ruby-line').nth(1)).toHaveText('東京とうきょうと重要');
  },
);

preparedAuthorTest('writing palette entries, shortcuts and named typography survive a reload', async ({ page, authorizeAuthor }) => {
  const { scene, second } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, '本文…');
  const input = editor(page);
  const palette = page.locator('.pg-editor-palette-menu');
  const display = page.locator('.pg-editor-display-menu');
  const search = palette.getByRole('searchbox', { name: '操作を検索' });
  await palette.locator('summary').click();
  await search.fill('ふりがな');
  await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
  await expect(palette).toHaveCount(0);
  await page.getByRole('button', { name: persistenceLabels.backToEditing, exact: true }).click();
  await expect(palette).not.toHaveAttribute('open', '');
  await palette.locator('summary').click();
  await expect(search).toHaveValue('');
  await search.fill('ふりがな');
  await openManuscriptScene(page, second);
  await expect(palette).not.toHaveAttribute('open', '');
  await palette.locator('summary').click();
  await expect(search).toHaveValue('');
  await search.fill('傍点');
  await openManuscriptScene(page, scene);
  await expect(palette).not.toHaveAttribute('open', '');
  await palette.locator('summary').click();
  await expect(search).toHaveValue('');
  await palette.getByRole('button', { name: '登録と設定' }).click();
  await palette.getByLabel('名前').fill('注記');
  await palette.getByLabel('挿入する文字（囲む場合は前側）').fill('［');
  await palette.getByLabel('後側（囲む場合のみ）').fill('］');
  await palette.getByRole('button', { name: '登録', exact: true }).click();
  await palette.getByRole('button', { name: '注記をお気に入りにする' }).click();
  await palette.getByLabel('注記のショートカット').press('Alt+Digit1');
  await palette.getByLabel('名前').fill('一点');
  await palette.getByLabel('挿入する文字（囲む場合は前側）').fill('…');
  await palette.getByRole('button', { name: '登録', exact: true }).click();
  await display.locator('summary').click();
  await page.getByLabel('組版プリセット').selectOption('bunko');
  await page.getByLabel('組版の名前').fill('推敲');
  await display.getByRole('button', { name: '現在の組版を保存' }).click();
  await expectMarkdown(page, '本文…');

  await page.reload();
  await input.press('Control+a');
  await input.press('Alt+Digit1');
  // Wrapping adds only the marks; the lone ellipsis inside the selection is not rewritten.
  await expectMarkdown(page, '［本文…］');
  await input.press('Control+z');
  await expectMarkdown(page, '本文…');
  await palette.locator('summary').click();
  await expect(palette.getByRole('group', { name: 'お気に入り' }).getByRole('button', { name: '注記を挿入' })).toBeVisible();
  await input.press('Control+a');
  await search.fill('ふりがな');
  const ruby = palette.getByRole('button', { name: 'ルビ', exact: true });
  await expect(ruby).toBeVisible();
  await expect(palette.getByRole('button', { name: '傍点', exact: true })).not.toBeVisible();
  await search.press('Tab');
  await expect(ruby).toBeFocused();
  await page.keyboard.press('Enter');
  const rubyDialog = page.getByRole('dialog', { name: 'ルビ' });
  await expect(rubyDialog.getByLabel('親文字')).toHaveValue('本文…');
  await page.keyboard.press('Escape');
  await expect(rubyDialog).not.toBeVisible();
  await search.fill('Alt+1');
  await expect(palette.getByRole('button', { name: '注記を挿入' })).toHaveCount(1);
  await search.fill('存在しない操作');
  await expect(palette.getByText('該当する操作がありません')).toBeVisible();
  await search.press('Escape');
  await expect(search).not.toBeVisible();
  await expect(input).toBeFocused();
  await input.press('Alt+Digit1');
  await expectMarkdown(page, '［本文…］');
  await input.press('Control+z');
  await expectMarkdown(page, '本文…');
  await palette.locator('summary').click();
  await expect(search).toHaveValue('');
  // The ellipsis filter doubles a lone mark; writing continues after what was actually inserted.
  await input.press('Control+End');
  await input.press('Enter');
  await search.fill('一点');
  await palette.getByRole('button', { name: '一点を挿入' }).click();
  // An accepted insertion closes the palette and writing continues in the manuscript.
  await expect(palette).not.toHaveAttribute('open', '');
  await expect(input).toBeFocused();
  await page.keyboard.type('続');
  await expectMarkdown(page, '本文……\n……続');
  await palette.locator('summary').click();
  await expect(search).toHaveValue('');
  await palette.getByRole('button', { name: '三点リーダーを挿入' }).click();
  await input.press('Control+z');
  await expectMarkdown(page, '本文……\n……続');

  // Escape pressed back in the manuscript closes a palette left open.
  await palette.locator('summary').click();
  await input.focus();
  await input.press('Escape');
  await expect(palette).not.toHaveAttribute('open', '');
  await expect(input).toBeFocused();

  // At every width of the manuscript the panel stays inside the action row.
  const section = page.locator('.pg-editor');
  const actions = page.locator('.pg-editor-actions');
  await palette.locator('summary').click();
  for (const width of [320, 504, 543, 544, 558, 640, 760]) {
    await section.evaluate((element: HTMLElement, value) => {
      element.style.width = `${value}px`;
    }, width);
    await expect
      .poll(async () => {
        const row = await actions.boundingBox();
        const panel = await palette.locator('.pg-editor-symbol-menu').boundingBox();
        if (!row || !panel) return 'missing';
        return panel.x >= row.x - 0.5 && panel.x + panel.width <= row.x + row.width + 0.5
          ? 'inside'
          : `${width}: ${panel.x}+${panel.width}`;
      })
      .toBe('inside');
  }
  await section.evaluate((element: HTMLElement) => {
    element.style.width = '';
  });
  await palette.locator('summary').click();

  // A named preset can be applied again after a setting changed.
  await display.locator('summary').click();
  const presets = page.getByLabel('組版プリセット');
  const size = page.getByLabel('原稿の文字サイズ');
  await presets.selectOption({ label: '推敲' });
  await size.fill('20');
  await size.blur();
  await presets.selectOption({ label: '推敲' });
  await expect(size).toHaveValue('16');
});

preparedAuthorTest('a selection stays visible and its tools never act on text scrolled away', async ({ page, authorizeAuthor }) => {
  const manuscript = ['紫陽花の向こうに、古い駅舎が見えた。', ...Array.from({ length: 80 }, (_, index) => `${index + 1}行目の本文。`)].join(
    '\n',
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, manuscript);
  const firstLine = page.locator('.cm-line').first();
  const toolbar = page.getByRole('toolbar', { name: '書式' });
  const input = editor(page);
  const select = async () => {
    await input.focus();
    await input.press('Control+Home');
    for (let index = 0; index < 3; index += 1) await input.press('Shift+ArrowRight');
  };

  // The selected part of the current line differs from the rest of it, in both display schemes.
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => localStorage.setItem('arcadia-theme-mode', value), theme);
    await page.reload();
    await select();
    const box = await firstLine.boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;
    const image = await page.screenshot({ clip: { x: box.x, y: box.y, width: box.width, height: box.height } });
    const colors = await page.evaluate(
      async ({ data, x }) => {
        const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
        if (!context) return [];
        context.drawImage(bitmap, 0, 0);
        // The leading above the glyphs holds the background only.
        return x.map(position => context.getImageData(position, 2, 1, 1).data.join(','));
      },
      { data: image.toString('base64'), x: [20, Math.floor(box.width) - 4] },
    );
    expect(colors[0], theme).not.toBe(colors[1]);
    await test.info().attach(`selection-${theme}`, { body: image, contentType: 'image/png' });
  }

  // A pointer selection offers the bar below the first line, not over the actions above the manuscript.
  await input.press('Control+Home');
  // Pinned to the start so that a narrower manuscript leaves the selected characters where they are.
  const manuscriptBox = page.locator('.manuscript-input');
  await manuscriptBox.evaluate((element: HTMLElement) => {
    element.style.alignSelf = 'flex-start';
    element.style.justifySelf = 'start';
    element.style.marginInline = '0';
  });
  const range = await firstLine.evaluate(line => {
    const range = document.createRange();
    const node = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode();
    if (!node) throw new Error('manuscript text is missing');
    range.setStart(node, 0);
    range.setEnd(node, 3);
    const rect = range.getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: rect.top, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(range.left + 1, range.y);
  await page.mouse.down();
  await page.mouse.move(range.right - 1, range.y, { steps: 5 });
  await page.mouse.up();
  await expect(toolbar).toBeVisible();
  expect((await toolbar.boundingBox())?.y).toBeGreaterThan(range.top);

  // A manuscript that no longer holds the bar closes it, although the selected characters have not moved.
  const start = () => firstLine.evaluate(line => line.getBoundingClientRect().left + line.getBoundingClientRect().top);
  const before = await start();
  await manuscriptBox.evaluate((element: HTMLElement) => {
    element.style.width = '150px';
  });
  await expect(toolbar).toBeHidden();
  expect(await start()).toBe(before);
  // A selection finished in a manuscript that is already too narrow does not offer the bar at all.
  await input.press('Control+Home');
  await page.mouse.move(range.left + 1, range.y);
  await page.mouse.down();
  await page.mouse.move(range.right - 1, range.y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('紫陽花');
  await page.evaluate(async () => {
    for (let frame = 0; frame < 3; frame += 1) await new Promise(resolve => requestAnimationFrame(resolve));
  });
  await expect(toolbar).toBeHidden();
  await manuscriptBox.evaluate((element: HTMLElement) => {
    element.style.width = '';
  });
  await input.press('Control+Home');
  await page.mouse.move(range.left + 1, range.y);
  await page.mouse.down();
  await page.mouse.move(range.right - 1, range.y, { steps: 5 });
  await page.mouse.up();
  await expect(toolbar).toBeVisible();

  // A scroll of a few pixels before the reserved frame withdraws the bar that the pointer release asked for.
  await input.press('Escape');
  await expect(toolbar).toBeHidden();
  const nudged = await input.evaluate(async element => {
    let node: Element | null = element;
    while (node && !(node.scrollHeight > node.clientHeight + 100 && /auto|scroll/u.test(getComputedStyle(node).overflowY)))
      node = node.parentElement;
    if (!node) return 0;
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    node.scrollTop += 4;
    const moved = node.scrollTop;
    for (let frame = 0; frame < 3; frame += 1) await new Promise(resolve => requestAnimationFrame(resolve));
    node.scrollTop = 0;
    return moved;
  });
  expect(nudged).toBe(4);
  await expect(toolbar).toBeHidden();
  // A press inside the old selection would drag its text, so the selection is collapsed first.
  await input.press('Control+Home');
  await page.mouse.move(range.left + 1, range.y);
  await page.mouse.down();
  await page.mouse.move(range.right - 1, range.y, { steps: 5 });
  await page.mouse.up();
  await expect(toolbar).toBeVisible();

  // Scrolling the surrounding panel closes the bar; the text stays as it was and the selection is kept.
  const scrolled = await input.evaluate(element => {
    let node: Element | null = element;
    while (node && !(node.scrollHeight > node.clientHeight + 100 && /auto|scroll/u.test(getComputedStyle(node).overflowY)))
      node = node.parentElement;
    if (!node) return 0;
    node.scrollTop = 360;
    return node.scrollTop;
  });
  expect(scrolled).toBe(360);
  await expect(toolbar).toBeHidden();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await input.focus();
  await input.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('紫陽花');
  // From the keyboard the actions above the manuscript scroll the selection away; the request brings it back.
  const panel = () => input.evaluate(element => element.getBoundingClientRect().top);
  await input.press('Control+Home');
  for (let index = 0; index < 40; index += 1) await input.press('ArrowDown');
  await input.press('Home');
  await input.press('Shift+ArrowRight');
  await input.press('Shift+ArrowRight');
  // Matches the line with or without the marks that the operations below add around its number.
  const line = page.locator('.cm-line', { hasText: /^\D*40\D*行目の本文。$/u });
  const actions = page.locator('.pg-editor-selection-menu');
  await actions.locator('summary').focus();
  await page.keyboard.press('Enter');
  const scrolledAway = await panel();
  await actions.getByRole('button', { name: '選択範囲の操作' }).press('Enter');
  await expect(toolbar.getByRole('button', { name: 'ルビ' })).toBeFocused();
  await expect(line).toBeInViewport();
  expect(await panel()).toBeLessThan(scrolledAway);
  await page.keyboard.press('Escape');

  // The palette never changes a selection that is out of view. It shows it and offers the operation there.
  const palette = page.locator('.pg-editor-palette-menu');
  for (const [name, confirm, applied] of [
    ['傍点', '傍点', '《《40》》行目の本文。'],
    ['鉤括弧を挿入', '「」を挿入', '「40」行目の本文。'],
  ] as const) {
    await palette.locator('summary').focus();
    await page.keyboard.press('Enter');
    if (name === '傍点') await palette.getByRole('searchbox', { name: '操作を検索' }).fill(name);
    await palette.getByRole('button', { name, exact: true }).press('Enter');
    const offered = toolbar.getByRole('button', { name: confirm, exact: true });
    await expect(offered).toBeVisible();
    await expect(line).toHaveText('40行目の本文。');
    await expect(palette).toHaveAttribute('open', '');
    await offered.click();
    await expect(line).toHaveText(applied);
    await expect(palette).not.toHaveAttribute('open', '');
    await input.press('Control+z');
    await expect(line).toHaveText('40行目の本文。');
  }

  // Nothing else was applied to the manuscript.
  await input.press('Control+Home');
  await expect(firstLine).toHaveText('紫陽花の向こうに、古い駅舎が見えた。');
});

test('work completion writes only the chosen ruby base, as one undo step, and keeps it after reload', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, '');
  const typed = '｜星喰いの獣《アストラヴォルフ》が目を覚ました。\nその夜、あすとら。';
  const completed = typed.replace('あすとら。', '星喰いの獣。');
  const input = editor(page);
  await input.click();
  await page.keyboard.insertText(typed);
  await expectMarkdown(page, typed);
  await expect.poll(() => persistedMarkdown(author, project.id, scene.id)).toBe(typed);
  await expectServerSaved(page);
  await input.press('ArrowLeft'); // before the closing 。

  const request = async () => {
    await page.getByRole('button', { name: '作品補完', exact: true }).press('Enter');
  };
  const candidate = page.getByRole('toolbar', { name: '作品補完の候補' }).getByRole('button', { name: /星喰いの獣/ });

  // Showing and cancelling candidates changes nothing, and the focus stays in the manuscript.
  await request();
  await expect(candidate).toBeVisible();
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(candidate).toBeHidden();
  await expect(input).toBeFocused();
  await expectMarkdown(page, typed);

  // A confirming key pressed before moving to a candidate is ordinary input; it never adopts one.
  await request();
  await expect(candidate).toBeVisible();
  await input.press('Enter');
  await expect(candidate).toBeHidden();
  await expectMarkdown(page, typed.replace('あすとら。', 'あすとら\n。'));
  await input.press('Control+z');
  await expectMarkdown(page, typed);

  // A remote Revision can open the same document with byte-identical text. Its old offer must not survive.
  await request();
  await expect(candidate).toBeVisible();
  const documentPath = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
  const reopened = await seedManuscriptRevisions(author, documentPath, [typed]);
  const remoteRead = page.waitForResponse(
    response => response.request().method() === 'GET' && new URL(response.url()).pathname === documentPath,
  );
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  const observed = await remoteRead;
  expect((await observed.json()).revision.id).toBe(reopened.id);
  await expect(candidate).toBeHidden();
  await expectMarkdown(page, typed);
  await input.focus();
  await input.press('Control+End');
  await input.press('ArrowLeft');

  // The same candidate remains selectable in a narrow manuscript, without spilling outside it.
  const manuscriptBox = page.locator('.manuscript-input');
  await manuscriptBox.evaluate((element: HTMLElement) => {
    element.style.width = '220px';
    element.style.alignSelf = 'flex-start';
  });
  await request();
  await expect(candidate).toBeVisible();
  const list = page.getByRole('toolbar', { name: '作品補完の候補' });
  const listBox = await list.boundingBox();
  const writingBox = await manuscriptBox.boundingBox();
  expect(listBox).not.toBeNull();
  expect(writingBox).not.toBeNull();
  if (listBox && writingBox) {
    expect(listBox.x).toBeGreaterThanOrEqual(writingBox.x - 1);
    expect(listBox.x + listBox.width).toBeLessThanOrEqual(writingBox.x + writingBox.width + 1);
  }
  // The author moves to the candidate and confirms it.
  await expect(input).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(candidate).toBeFocused();
  await page.keyboard.press('Enter');
  await expectMarkdown(page, completed);
  await input.press('Control+z');
  await expectMarkdown(page, typed);
  await input.press('Control+y');
  await expectMarkdown(page, completed);
  await expect.poll(() => persistedMarkdown(author, project.id, scene.id)).toBe(completed);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expectMarkdown(page, completed);
});

test('the library, the guide and a manuscript keep their addresses and protect the draft', {
  tag: '@author-desktop',
}, async ({ page, authorizeAuthor }) => {
  const { project, scene } = await createOAuthWritingFixture(authorizeAuthor, page);
  const scenePath = `/desktop/projects/${project.id}/scenes/${scene.id}`;
  const at = (path: string) => expect.poll(() => new URL(page.url()).pathname).toBe(path);

  await openLibrary(page);
  await at('/desktop/');
  await page.getByRole('link', { name: 'ヘルプ', exact: true }).click();
  await page.locator('a[href^="/desktop/help/first-work"]').click();
  await page.getByRole('link', { name: '作品を作成する' }).click();
  await at('/desktop/');
  const creation = page.getByRole('dialog');
  await expect(creation.getByLabel('作品名')).toHaveValue('');
  await creation.getByRole('button', { name: '閉じる' }).click();
  await expect(creation).toHaveCount(0);
  const resume = page.getByRole('region', { name: '前回の執筆' });
  await expect(resume.getByRole('heading', { name: project.title, exact: true })).toBeVisible();
  await resume.getByRole('link', { name: '執筆を再開' }).click();
  await at(scenePath);
  await expect(editor(page)).toBeVisible();
  await page.goBack();
  await at('/desktop/');
  await page.goForward();
  await at(scenePath);
  await expect(editor(page)).toBeVisible();

  await page.getByRole('link', { name: 'ヘルプ', exact: true }).click();
  await at('/desktop/help/');
  await expect(page.getByRole('heading', { level: 1, name: '利用ガイド' })).toBeVisible();
  for (const article of helpArticles) await expect(page.getByRole('link', { name: article.title, exact: true })).toBeVisible();
  await page.getByRole('link', { name: '保存・復旧・エクスポート', exact: true }).click();
  await at('/desktop/help/save-and-recovery');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: '保存・復旧・エクスポート' })).toBeVisible();
  await expect(page.getByRole('link', { name: '原稿へ戻る' })).toHaveAttribute('href', scenePath);
  await page.goBack();
  await at('/desktop/help/');
  await page.goBack();
  await at(scenePath);
  await expect(editor(page)).toBeVisible();
  await page.getByRole('link', { name: 'ヘルプ', exact: true }).click();
  await page.getByRole('link', { name: '保存・復旧・エクスポート', exact: true }).click();
  await page.getByRole('link', { name: '原稿へ戻る' }).click();
  await at(scenePath);
  await expect(editor(page)).toBeVisible();

  await page.goto(new URL('/desktop/help/unknown', page.url()).href);
  await expect(page.getByRole('heading', { level: 1, name: '記事が見つかりません' })).toBeVisible();
  await page.goto(new URL(scenePath, page.url()).href);
  await expect(editor(page)).toBeVisible();

  // A draft that cannot be protected holds the author on the manuscript, by button and by history alike.
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'persistenceDrafts') throw new DOMException('Injected guard failure', 'QuotaExceededError');
      return original.apply(this, args);
    };
  });
  await editor(page).press('End');
  await editor(page).press('!');
  await page.getByRole('link', { name: 'マイライブラリ', exact: true }).click();
  await expect(page.locator('.pg-editor').getByRole('alert').first()).toBeVisible();
  await at(scenePath);
  await expect(editor(page)).toContainText('!');
});

preparedAuthorTest(
  'directional menu reaches the existing commands without confirming on its own or changing the saved layout',
  { tag: '@author-desktop' },
  async ({ page, authorizeAuthor }) => {
    await createOAuthWritingFixture(authorizeAuthor, page);
    const input = editor(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    const bar = page.locator('.st-studio-topbar');
    await expect(bar.getByRole('link', { name: 'マイライブラリ' })).toBeVisible();
    await expect(bar.locator('[data-ux-control="WRT-01.A"]')).toBeVisible();
    await expect(bar.locator('[data-ux-control="WRT-01.B"]')).toBeVisible();
    await expect(bar.locator('.pg-save-state')).toBeVisible();
    await expect(bar.getByRole('button', { name: '道具', exact: true })).toBeVisible();
    await expect(bar.getByRole('button', { name: '操作を検索' })).toBeVisible();
    await expect(bar.getByRole('button', { name: 'AIに依頼', exact: true })).not.toBeVisible();
    for (const width of [1440, 1024, 720, 480]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(bar.locator('[data-ux-control="WRT-01.A"]')).toBeInViewport();
      await expect(bar.locator('[data-ux-control="WRT-01.B"]')).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const protection = bar.locator('.pg-save-state');
      await protection.locator('button[popovertarget]').click();
      await expect(protection.locator('.pg-save-state-detail')).toBeInViewport();
      const bounds = await protection.locator('.pg-save-state-detail').boundingBox();
      expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1).toBe(true);
      await protection.locator('button[popovertarget]').click();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await replaceManuscript(page, '道具を使う前の本文。');
    const layouts = () =>
      page.evaluate(() =>
        JSON.stringify(Object.entries(localStorage).filter(([key]) => key.includes('workspace') && !key.includes('workspace-recent'))),
      );
    const menu = page.locator('dialog[open]');
    const at = (direction: string) => menu.locator(`button[data-direction="${direction}"]`);

    // Keyboard: fixed directions, a reason instead of a moved position, and Escape back to writing.
    await input.focus();
    await page.keyboard.press('Control+Shift+E');
    await expect(at('north')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(at('east')).toBeDisabled();
    await expect(at('east')).toHaveAccessibleDescription(/./u);
    await page.keyboard.press('Escape');
    await expect(at('east')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(input).toBeFocused();

    // A held Enter stops at the level it opened instead of confirming the command that receives focus.
    await page.keyboard.press('Control+Shift+E');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(menu.getByRole('heading', { name: '配置' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    // A temporary reference from the menu keeps the saved layout and the manuscript.
    const saved = await layouts();
    await page.getByRole('button', { name: '道具', exact: true }).click();
    await at('north').click();
    await at('north').click();
    await expect(page.locator('[data-reference-panel="inspector"]')).toBeVisible();
    expect(await layouts()).toBe(saved);
    await expectMarkdown(page, '道具を使う前の本文。');

    // Marking: holding only shows a candidate, and releasing over it requests the existing command.
    const drag = async (x: number, y: number, release: boolean) => {
      const origin = await menu.locator('button[data-marking]').boundingBox();
      if (!origin) throw new Error('marking origin is not visible');
      const from = { x: origin.x + origin.width / 2, y: origin.y + origin.height / 2 };
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + x, from.y + y, { steps: 5 });
      if (release) await page.mouse.up();
    };
    await page.getByRole('button', { name: '道具', exact: true }).click();
    await drag(-100, 0, true);
    await expect(menu.getByRole('heading', { name: '配置' })).toBeVisible();
    const workspace = page.locator('.st-workspace');
    await drag(0, -70, false);
    await expect(workspace).not.toHaveAttribute('data-maximized-panel', 'editor');
    await page.mouse.up();
    await expect(menu).toHaveCount(0);
    await expect(workspace).toHaveAttribute('data-maximized-panel', 'editor');

    // Saving from the menu goes through the same command as the toolbar button.
    await input.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('続き。');
    await page.keyboard.press('Control+Shift+E');
    await at('south').click();
    await at('west').click();
    await expectServerSaved(page);
    await expectMarkdown(page, '道具を使う前の本文。続き。');
  },
);
